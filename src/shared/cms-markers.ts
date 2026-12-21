/**
 * The CMS asset and reference marker factories. A marker is a Zod string tagged with a `CMS_*` meta key,
 * which `zodToFieldSchema` reads back. The admin uses one repository picker for `imagePath()` and astro's `image()`.
 */
import { z } from "astro/zod";
import type { ResolvedImage } from "@/site/images";
import {
  CMS_IMAGE,
  CMS_FILE,
  CMS_REFERENCE,
  CMS_LINK,
  CMS_ANCHOR,
  CMS_LOCALIZED,
  CMS_RICH_TEXT,
  type RichTextMode,
} from "@/shared/field-schema";
import { allowedLinks } from "@/shared/links";
import { anchorIds } from "@/shared/anchors";
import { parseRichText, richTextToHtml } from "@/shared/rich-text";

/** What a component's `image()` prop is resolved with, `resolveImage` on the site. */
export type ImageResolver = (path: string) => Promise<ResolvedImage>;

/** A repository image path, also how the admin recognizes Astro's collection `image()`. */
export const imagePathMarker = () => z.string().meta({ [CMS_IMAGE]: "repo" });

/**
 * A collection image field taking a file from either library: an object-store URL as it is, anything
 * else through astro's `image()`. Typed as what arrives, so handling only `ImageMetadata` is a compile error.
 *
 * @example
 * ```ts
 * schema: ({ image }) => z.object({ cover: libraryImage(image) })
 * ```
 */
export function libraryImage<T extends z.ZodType>(image: () => T) {
  return z.union([z.url(), image()]).meta({ [CMS_IMAGE]: true });
}

/** A Zod string naming a file in the media library, resolved to a bundled URL. */
export const fileMarker = () => z.string().meta({ [CMS_FILE]: true });

/** A Zod string holding a relative, http, https, mailto or tel URL, the only field a URL may be written into. */
export const linkMarker = () => allowedLinks(z.string()).meta({ [CMS_LINK]: true });

/** A Zod string holding an element id the component renders, which lets a `#id` link in the entry be checked. */
export const anchorMarker = () => anchorIds(z.string()).meta({ [CMS_ANCHOR]: true });

/** Markdown in Git, validated HTML on the site. Inline mode omits the wrapping paragraph. */
export const richTextMarker = ({ mode = "block" }: { mode?: RichTextMode } = {}) =>
  z.string().pipe(
    z
      .transform((text: string, ctx) => {
        const tree = parseRichText(text, mode, ctx);

        return tree ? richTextToHtml(tree, mode) : z.NEVER;
      })
      .meta({ [CMS_RICH_TEXT]: mode }),
  );

/** One value per content language, stored as `{ de: "…", en: "…" }` and read with `pickLocale`. Saves and builds require the default language. */
export const localizedMarker = <T extends z.ZodType>(schema: T) =>
  z.record(z.string(), schema).meta({ [CMS_LOCALIZED]: true });

/** A Zod string that references an entry id in another collection. */
export const referenceMarker = (collection: string) =>
  z.string().meta({ [CMS_REFERENCE]: collection });

/** What a component's props function is handed, mirroring astro's `({ image })` bag and keeping a component's `image()` out of a `content.config.ts`. */
export function schemaHelpers(resolveImage: ImageResolver) {
  return {
    // The marker sits on the transform, the side of the pipe that `zodToFieldSchema` lowers.
    // A lambda, since a transform also hands over its context, which `resolveImage` would take for its `base`.
    image: (): z.ZodPipe<z.ZodString, z.ZodTransform<ResolvedImage, string>> =>
      z
        .string()
        .pipe(z.transform((path: string) => resolveImage(path)).meta({ [CMS_IMAGE]: true })),
    imagePath: imagePathMarker,
    file: fileMarker,
    link: linkMarker,
    anchor: anchorMarker,
    richText: richTextMarker,
    localized: localizedMarker,
    reference: referenceMarker,
  };
}
