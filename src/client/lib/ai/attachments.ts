import type { FileUIPart } from "ai";
import i18n from "i18next";
import { config } from "@/client/lib/config";
import type { ResolvedImageOptimization } from "@/integration/types";
import { hasAllowedExtension, mediaRef, repoAssetName, uniqueMediaPath } from "@/shared/media";
import { formatSize, refusalOf, takenPaths, uploadMedia, uploadPath } from "@/client/lib/media";
import { queryClient } from "@/client/lib/query-client";
import { mediaQuery, uploadBatch } from "@/client/queries/use-media";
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

/**
 * An image as the model is shown it, at the long edge most vision models scale to anyway.
 * Larger ones cost more tokens and relay bytes, and resend with every step of the turn.
 */
const MODEL_IMAGE: ResolvedImageOptimization = {
  maxDimension: 1568,
  // No `format`, since a transparent PNG turned JPEG would turn black.
  quality: 0.85,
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

/** What `read` makes of an attached file, a failure naming the file rather than the parser's reason. */
async function readAttachment<T>(file: File, read: (file: File) => Promise<T>): Promise<T> {
  try {
    return await read(file);
  } catch (cause) {
    throw new Error(
      i18n.t(($) => $.ai.attachUnreadable, { name: file.name }),
      { cause },
    );
  }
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

async function placeAttachment(file: File): Promise<File> {
  const scaled = await optimizeImage(file, config.media.repo.imageOptimization);
  // As the media library names an upload, so `#` and `?` do not refuse it.
  const optimized = new File([scaled], repoAssetName(scaled.name), {
    type: scaled.type,
    lastModified: scaled.lastModified,
  });
  const refusal = refusalOf("repo", optimized);

  if (refusal) throw new Error(`${optimized.name}: ${refusal}`);

  return optimized;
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
          text: truncate(
            (await readAttachment(file, extractDocumentText)).trim(),
            MAX_DOCUMENT_CHARS,
          ),
        },
      })),
    ),
    Promise.all(
      images.map(({ file }) =>
        readAttachment(file, async () => imageToFilePart(await optimizeImage(file, MODEL_IMAGE))),
      ),
    ),
    Promise.all(
      images
        .filter(({ file, save }) => save && !saved.has(file))
        .map(async ({ file }) => ({ file, optimized: await placeAttachment(file) })),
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

  const library = "repo";
  const names = placed.length
    ? takenPaths(await queryClient.fetchQuery({ ...mediaQuery(library), staleTime: 0 }))
    : new Set<string>();

  const writes = [];

  // Named one after another, each taking its path from those after it.
  for (const { file, optimized } of placed) {
    const named = await uploadPath({ library, path: optimized.name });
    const path = uniqueMediaPath(named, names);

    names.add(path);
    writes.push({ library, path, file, optimized } as const);
  }

  await uploadBatch(writes, async ({ file, optimized, ...location }) => {
    // The model is handed the reference content stores, not the library path,
    // since the only thing it does with it is write it into a field.
    saved.set(file, mediaRef(await uploadMedia(location, optimized), config.media));
  });

  const refs = images.flatMap(({ file, save }) => {
    const ref = save ? saved.get(file) : undefined;

    return ref ? [ref] : [];
  });

  return refs.length > 0 ? [...parts, { type: "data-savedMedia", data: { refs } }] : parts;
}
