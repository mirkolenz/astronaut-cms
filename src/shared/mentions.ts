/**
 * What a content file references, declared by a schema or, for a library file, mentioned in prose,
 * which blocks a deletion but no rename updates. Loaded on demand, as it brings the content parsers.
 */
import type { Nodes, Root } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { basename } from "pathe";
import { parseBody, validateTree } from "@/shared/body-validation";
import { BoundedCache, contentKey } from "@/shared/coalesce";
import { parseContent, parseMultiEntryFile, type MultiEntryFile } from "@/shared/content-parser";
import { ContentValidationError } from "@/shared/diagnostics";
import { declaredAssets } from "@/shared/entry-assets";
import { decodedUrl, descendants } from "@/shared/markdown-images";
import { isAttribute, isJsxElement } from "@/shared/mdx-attributes";
import { libraryAdmits, mediaPath, type MediaLibraryId } from "@/shared/media";
import { hasEscapes, needleOf } from "@/shared/mention-filter";
import { sleep } from "@/shared/parallel";
import {
  targetKey,
  type Mention,
  type ScannedEntry,
  type ScannedText,
  type Target,
} from "@/shared/references";
import { dataLeaves } from "@/shared/resolvable-leaves";
import type { ToolConfig } from "@/shared/tools/types";
import type { ComponentSchemaMap } from "@/shared/field-schema";
import {
  dataFormatOf,
  globEntry,
  type CollectionManifestEntry,
  type EntryContent,
} from "@/shared/types";
import { isAbsoluteUrl } from "@/shared/url";

/** What parsing needs to know about the site. */
export type MentionConfig = Pick<ToolConfig, "collections" | "media"> & {
  components: ComponentSchemaMap;
};

/** What sets a path apart from the prose or markup around it. */
const DELIMITERS = /[\s"'`<>()[\]{},=|*]+/;

/** Punctuation that ends a sentence rather than a path, the lookbehind keeping a long run linear. */
const TRAILING_PUNCTUATION = /(?<![.:;!?])[.:;!?]+$/;

/** The words of a text that may name a file, without the query or fragment of a relative one. */
function pathTokens(text: string): string[] {
  return text.split(DELIMITERS).flatMap((word) => {
    const trimmed = word.replace(TRAILING_PUNCTUATION, "");
    const token = isAbsoluteUrl(trimmed) ? trimmed : (trimmed.split(/[?#]/, 1)[0] ?? "");

    return decodedUrl(token).includes(".") ? [token] : [];
  });
}

/** The literal text of a node: its prose or code, a link's URL, or a prop's string. */
function literals(node: Nodes): string[] {
  if (isJsxElement(node)) {
    return node.attributes.flatMap((attr) =>
      isAttribute(attr) && typeof attr.value === "string" ? [attr.value] : [],
    );
  }

  if ("url" in node) return [node.url];

  return "value" in node ? [node.value] : [];
}

/** The tree of a body, null for a data format or a body that does not parse. */
function parsed({ body, format }: Pick<EntryContent, "body" | "format">): Root | null {
  try {
    return parseBody(body, format);
  } catch {
    return null;
  }
}

/** Paths and object-store URLs a body mentions with no schema to declare them: each literal whole and each word in it that may name a file. A body that does not parse is read as prose. */
function* textualPaths(body: string, root: Root | null): Generator<string> {
  for (const text of root ? descendants(root).flatMap(literals) : [body]) {
    for (const candidate of [text.trim(), ...pathTokens(text)]) yield decodedUrl(candidate);
  }
}

/** Everything one entry references, each target once with the strongest evidence for it. */
export function entryMentions(
  col: CollectionManifestEntry,
  entry: Pick<EntryContent, "data" | "body" | "format" | "path">,
  { media, components }: Omit<MentionConfig, "collections">,
): Mention[] {
  const root = parsed(entry);
  const body = root ? validateTree(root, components) : { leaves: [], images: [] };
  const leaves = [...dataLeaves(col.schema, entry.data), ...body.leaves];
  const mentions: Mention[] = leaves.flatMap((leaf) =>
    leaf.kind === "reference" && leaf.collection
      ? [
          {
            target: { collection: leaf.collection, id: leaf.value },
            where: leaf.path,
            declared: !leaf.guess,
          },
        ]
      : [],
  );
  // Keyed by the library file a value resolves to, so a file is counted once however it is spelled.
  const seen = new Set<string>();

  for (const { leaf, location } of declaredAssets(leaves, body.images, media, entry.path)) {
    if (!location) continue;

    seen.add(targetKey(location));
    mentions.push({ target: location, where: leaf.path, declared: !leaf.guess });
  }

  return [...mentions, ...proseMentions(entry.body, root, entry.path, media, seen)];
}

/** The library files `text` mentions as prose, past those in `seen`. */
function proseMentions(
  text: string,
  root: Root | null,
  path: string,
  media: MentionConfig["media"],
  seen = new Set<string>(),
): Mention[] {
  const mentions: Mention[] = [];

  for (const value of textualPaths(text, root)) {
    const location = mediaPath(value, media, path);

    if (!location || seen.has(targetKey(location)) || !libraryAdmits(media, location)) continue;

    seen.add(targetKey(location));
    mentions.push({ target: location, where: ["body"], declared: false });
  }

  return mentions;
}

/** Mentions by the contents they were read from, so after a write only what changed is parsed again. */
const known = new BoundedCache<Mention[]>(20_000);

/** How long parsing holds the main thread before the UI gets a turn. */
const SLICE_MS = 40;

/**
 * What the entries and source files of `files` reference, only those that reference anything, of
 * `targets` where given. An entry that does not parse is read as prose, so the files it mentions
 * still block their deletion, and so is a source file, which only the site's parser reads.
 */
export async function scanEntries(
  config: MentionConfig,
  files: readonly ScannedText[],
  targets?: readonly Target[],
): Promise<ScannedEntry[]> {
  const wanted = targets && new Set(targets.map(targetKey));
  const scanned: ScannedEntry[] = [];
  let since = performance.now();

  for (const { path, blob, text, entries } of files) {
    // The one file of a file collection is parsed once for all of its entries.
    let container: MultiEntryFile | undefined;

    for (const { collection, id, format } of entries) {
      if (performance.now() - since > SLICE_MS) {
        await sleep(0);
        since = performance.now();
      }

      const col = config.collections[collection];
      const asProse = () => proseMentions(text, null, path, config.media);
      const parse = (): Mention[] => {
        try {
          if (!col || !format) return asProse();

          const dataFormat = col.loaderType === "file" ? dataFormatOf(path) : undefined;

          if (dataFormat) container ??= parseMultiEntryFile(text, dataFormat);

          const data = container?.entries.get(id);
          const content = dataFormat ? data && { data, body: "" } : parseContent(text, format);

          return content ? entryMentions(col, { ...content, format, path }, config) : asProse();
        } catch (error) {
          if (!(error instanceof ContentValidationError)) throw error;

          return asProse();
        }
      };
      const key = contentKey({ collection, id, path, blob });
      const mentions = (key && known.get(key)) || known.keep(key, parse());

      const found = wanted ? mentions.filter((m) => wanted.has(targetKey(m.target))) : mentions;

      if (found.length > 0) {
        scanned.push({ entry: { collection, id, path, format }, mentions: found });
      }
    }
  }

  return scanned;
}

/** The entries a content file at `path` holds with `text`, a source file or one that does not parse standing for itself. */
function entriesIn(
  { collections }: MentionConfig,
  path: string,
  text: string,
): ScannedText["entries"] {
  return Object.entries(collections).flatMap(([collection, col]) => {
    if (col.loaderType === "glob") {
      const entry = globEntry(col, path);

      return entry ? [{ collection, id: entry.id, format: entry.format }] : [];
    }

    if (col.loaderFileName !== path) return [];

    const format = col.loaderType === "file" ? dataFormatOf(path) : null;

    if (!format) return [{ collection, id: basename(path) }];

    try {
      return [...parseMultiEntryFile(text, format).entries.keys()].map((id) => ({
        collection,
        id,
        format,
      }));
    } catch (error) {
      if (!(error instanceof ContentValidationError)) throw error;

      return [{ collection, id: collection }];
    }
  });
}

/** What the content file at `path` references of `targets` with `text` as its content. */
export const scanFile = (
  config: MentionConfig,
  path: string,
  text: string,
  targets: readonly Target[],
): Promise<ScannedEntry[]> =>
  scanEntries(config, [{ path, text, entries: entriesIn(config, path, text) }], targets);

/**
 * The `paths` of `library` that `files` may use, erring toward yes, as a file trashed for nothing
 * breaks a page: by their name anywhere in a text, and where escapes may hide it, by what parsing finds.
 */
export async function mentionedPaths(
  config: MentionConfig,
  files: readonly ScannedText[],
  library: MediaLibraryId,
  paths: readonly string[],
): Promise<string[]> {
  const targets = paths.map((path) => ({ library, path }));
  const escaped = files.filter(({ text }) => hasEscapes(text));
  const mentions = [
    ...(await scanEntries(config, escaped, targets)).flatMap((entry) => entry.mentions),
    // As prose too, which reads what no schema declares, such as an encoded URL in a data file,
    // and as CommonMark, which resolves a character reference that a bare link of GFM and other formats keep as written.
    ...escaped.flatMap(({ path, text }) =>
      [null, fromMarkdown(text)].flatMap((root) => proseMentions(text, root, path, config.media)),
    ),
  ];
  const found = new Set(mentions.map(({ target }) => targetKey(target)));
  // Without backslashes, which escape punctuation in formats the CMS does not parse.
  const texts = files.map(({ text }) => text.replaceAll("\\", ""));

  return targets
    .filter((target) => {
      const needle = needleOf(target);

      return found.has(targetKey(target)) || texts.some((text) => text.includes(needle));
    })
    .map(({ path }) => path);
}
