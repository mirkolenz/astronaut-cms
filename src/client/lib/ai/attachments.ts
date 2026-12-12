import type { FileUIPart } from "ai";
import i18n from "@/client/i18n";
import config from "@/client/lib/config";
import type { ResolvedImageOptimization } from "@/integration/types";
import {
  hasAllowedExtension,
  mediaLibraries,
  mediaLibrary,
  mediaRef,
  uniqueMediaPath,
  type MediaLibraryId,
} from "@/shared/media";
import { formatSize, refusalOf, uploadMedia, uploadPath } from "@/client/lib/media";
import { queryClient } from "@/client/lib/query-client";
import { mediaQuery } from "@/client/queries/use-media";
import { optimizeImage } from "@/client/lib/image-utils";
import { jsonBytes, requestBudget, truncate } from "@/client/lib/ai/history";
import type { CmsUIPart } from "@/client/lib/ai/messages";
import { extractInWorker } from "@/client/lib/ai/workers/extraction";
import docxWorker from "@/client/lib/ai/workers/docx?worker&url";
import pdfWorker from "@/client/lib/ai/workers/pdf?worker&url";

const WORD_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/** The image types every vision model reads. */
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];

const DOCUMENT_EXTENSIONS = [".txt", ".md", ".pdf", ".docx"];

// The composer accepts images (shown to the model, optionally saved to the
// media library) and documents (converted to plain text in the browser so any
// model, multimodal or not, can read them). `.doc` (legacy binary) is not
// supported by mammoth, only the modern `.docx`. This only filters the picker,
// a pasted or dropped file is checked by `attachmentRefusal`.
export const ATTACHMENT_ACCEPT = [
  ...IMAGE_TYPES,
  "text/*",
  "application/pdf",
  WORD_MIME,
  ...DOCUMENT_EXTENSIONS,
].join(",");

/** Files one message may carry. */
export const MAX_ATTACHMENTS = 10;

/** The largest file read at all, before it is scaled down or extracted. */
const MAX_FILE_BYTES = 20 * 1024 * 1024;

/** The most of one document the model reads, about 25k tokens. */
const MAX_DOCUMENT_CHARS = 100_000;

/** An image as the model is shown it, enough for any detail it can use. */
const MODEL_IMAGE: ResolvedImageOptimization = {
  maxWidth: 2048,
  maxHeight: 2048,
  // No `format`, since a transparent PNG turned JPEG would turn black.
  maxFileSize: 1024 * 1024,
  quality: 0.85,
  minQuality: 0.5,
};

/** What the attachments of one message may take of a relay request, the rest left to the history. */
const attachmentBudget = requestBudget(1 / 2);

export interface ComposerAttachment {
  id: string;
  file: File;
  // Images only: also store the file in the media library so the assistant can
  // reference it in content. Documents are always turned into text.
  save: boolean;
}

export const isImageAttachment = (file: File): boolean => IMAGE_TYPES.includes(file.type);

const isDocument = (file: File): boolean =>
  file.type.startsWith("text/") ||
  file.type === "application/pdf" ||
  file.type === WORD_MIME ||
  hasAllowedExtension(file.name, DOCUMENT_EXTENSIONS);

/** Why a file cannot be attached, or null when it can. */
export function attachmentRefusal(file: File): string | null {
  if (!isImageAttachment(file) && !isDocument(file)) {
    return i18n.t(($) => $.ai.attachUnsupported, { name: file.name });
  }

  if (file.size > MAX_FILE_BYTES) {
    return i18n.t(($) => $.ai.attachTooLarge, {
      name: file.name,
      size: formatSize(MAX_FILE_BYTES),
    });
  }

  return null;
}

// Extracts readable text from a document entirely client-side: PDFs via pdf.js
// (bundled by unpdf), Word `.docx` via mammoth, each in a worker of its own, and
// everything else as UTF-8 text.
async function extractDocumentText(file: File): Promise<string> {
  if (file.type === "application/pdf" || hasAllowedExtension(file.name, [".pdf"])) {
    return extractInWorker(pdfWorker, file);
  }

  if (file.type === WORD_MIME || hasAllowedExtension(file.name, [".docx"])) {
    return extractInWorker(docxWorker, file);
  }

  return file.text();
}

// A data URL (not a blob URL), because the part is serialized into the model request.
const fileToDataUrl = async (file: File): Promise<string> =>
  `data:${file.type || "application/octet-stream"};base64,${(await file.bytes()).toBase64()}`;

async function imageToFilePart(file: File): Promise<FileUIPart> {
  return {
    type: "file",
    filename: file.name,
    mediaType: file.type,
    url: await fileToDataUrl(file),
  };
}

/**
 * The first library that takes an attachment, as that library would optimize
 * it. No editor picks one here, so the repository library is preferred and the
 * object store takes what the repository refuses. Libraries optimizing alike
 * share one encode.
 */
async function placeAttachment(file: File): Promise<{ library: MediaLibraryId; optimized: File }> {
  const encodes = new Map<string, Promise<File>>();
  let refusal: string | null = null;

  for (const library of mediaLibraries(config.media)) {
    const settings = mediaLibrary(config.media, library).imageOptimization;
    const key = JSON.stringify(settings);
    const encode = encodes.get(key) ?? optimizeImage(file, settings);

    encodes.set(key, encode);

    const optimized = await encode;

    refusal = refusalOf(library, optimized);

    if (!refusal) return { library, optimized };
  }

  throw new Error(refusal ?? `No media library accepts "${file.name}".`);
}

/**
 * References of attachments already in the library, so a send retried after a
 * failure does not save them again under a new name. Keyed weakly, so a
 * removed attachment takes its entry with it.
 */
const saved = new WeakMap<File, string>();

/**
 * Turns the composed text and attachments into the parts of a message: images
 * scaled down for the model (and, when flagged, uploaded to the media library),
 * documents read to text, and the references of what was saved.
 */
export async function prepareMessage(
  text: string,
  attachments: ComposerAttachment[],
): Promise<CmsUIPart[]> {
  const { image: images = [], document: texts = [] } = Object.groupBy(attachments, ({ file }) =>
    isImageAttachment(file) ? "image" : "document",
  );

  // Everything that can fail without leaving a trace runs first and side by
  // side, each document in a worker of its own, so a file that cannot be read
  // never strands an upload that already landed.
  const [documents, shown, placed] = await Promise.all([
    Promise.all(
      texts.map(async ({ file }) => ({
        type: "data-document" as const,
        data: {
          name: file.name,
          text: truncate((await extractDocumentText(file)).trim(), MAX_DOCUMENT_CHARS),
        },
      })),
    ),
    Promise.all(
      images.map(async ({ file }) => imageToFilePart(await optimizeImage(file, MODEL_IMAGE))),
    ),
    Promise.all(
      images
        .filter(({ file, save }) => save && !saved.has(file))
        .map(async ({ file }) => ({ file, ...(await placeAttachment(file)) })),
    ),
  ]);
  const prompt = text.trim();
  const parts: CmsUIPart[] = [
    ...(prompt ? [{ type: "text" as const, text: prompt }] : []),
    ...documents,
    ...shown,
  ];

  // Checked before anything is uploaded, so a message too large to send leaves nothing behind.
  if (jsonBytes(parts) > attachmentBudget) throw new Error(i18n.t(($) => $.ai.attachTotalTooLarge));

  // Nobody is asked whether to overwrite here, so every saved attachment gets a
  // free name instead. Each library is listed once and grown as uploads land, so
  // two attachments in one message cannot replace each other either.
  const taken = new Map<MediaLibraryId, Promise<Set<string>>>();
  const takenIn = (library: MediaLibraryId): Promise<Set<string>> => {
    const names =
      taken.get(library) ??
      // Always fetched, since a stale listing could hide a name that is taken.
      queryClient
        .fetchQuery({ ...mediaQuery(library), staleTime: 0 })
        .then((files) => new Set(files.map((file) => file.path)));

    taken.set(library, names);

    return names;
  };

  for (const { file, library, optimized } of placed) {
    const [names, named] = await Promise.all([
      takenIn(library),
      uploadPath({ library, path: optimized.name }),
    ]);
    const path = uniqueMediaPath(named, names);

    names.add(path);
    await uploadMedia({ library, path }, optimized);
    // The model is handed the reference content stores, not the library path,
    // since the only thing it does with it is write it into a field.
    saved.set(file, mediaRef({ library, path }, config.media));
  }

  const refs = images.flatMap(({ file, save }) => {
    const ref = save ? saved.get(file) : undefined;

    return ref ? [ref] : [];
  });

  return refs.length > 0 ? [...parts, { type: "data-savedMedia", data: { refs } }] : parts;
}
