/**
 * The integration and the save endpoint read the site's schemas and parsers
 * without running Astro's filesystem loaders.
 */
import { z } from "astro/zod";
import type * as AstroContentConfig from "astro/content/config";
import type * as AstroLoaders from "astro/loaders";
import { imagePathMarker } from "@/shared/cms-markers";
import type { AssertNever } from "@/shared/types";

export { z };
export { referenceMarker as reference } from "@/shared/cms-markers";

// The options astro's own `glob()` takes, so the two fields read back below are
// named after astro's rather than after a copy of them.
type AstroGlobOptions = Parameters<typeof AstroLoaders.glob>[0];

/**
 * Shape captured by the `glob`/`file` loader stubs. `load-config.ts` reads
 * these fields back to recover the loader's pattern/base/file name.
 */
export interface LoaderMarker {
  __cmsPattern?: string | string[] | null;
  __cmsBase?: string | URL | null;
  __cmsFileName?: string | null;
  __cmsCustomParser?: NonNullable<Parameters<typeof AstroLoaders.file>[1]>["parser"];
  __cmsCustomId?: true;
}

const schemaHelpers = { image: imagePathMarker };

export type SchemaHelpersMirrorAstro = AssertNever<
  Exclude<keyof AstroContentConfig.SchemaContext, keyof typeof schemaHelpers>
>;

export interface RawCollection {
  type?: string;
  schema?: z.ZodType | ((helpers: typeof schemaHelpers) => z.ZodType);
  loader?: LoaderMarker & { schema?: z.ZodType };
}

export function resolveSchema({ schema, loader }: RawCollection): z.ZodType | undefined {
  const resolved =
    typeof schema === "function" ? schema(schemaHelpers) : (schema ?? loader?.schema);

  if (resolved !== undefined && typeof resolved.safeParseAsync !== "function") {
    throw new Error("Expected a Zod schema for the content collection.");
  }

  return resolved;
}

export function defineCollection<T>(config: T): T {
  return config;
}

export function glob(
  options: Pick<AstroGlobOptions, "pattern" | "base" | "generateId">,
): LoaderMarker {
  return {
    __cmsPattern: options.pattern,
    // Astro reads from the project root when no base is given.
    __cmsBase: options.base ?? ".",
    ...(options.generateId && { __cmsCustomId: true }),
  };
}

export function file(
  fileName: Parameters<typeof AstroLoaders.file>[0],
  options?: Parameters<typeof AstroLoaders.file>[1],
): LoaderMarker {
  return {
    __cmsFileName: fileName ?? null,
    __cmsCustomParser: options?.parser,
  };
}

// --- Drift assertions ------------------------------------------------------

// Each fails to compile if astro grows a config-time export this module does not
// stand in for, which would otherwise surface as a `TypeError` at config:setup
// in any site whose content config uses it.
export type AllLoadersStubbed = AssertNever<Exclude<keyof typeof AstroLoaders, "glob" | "file">>;

// `defineLiveCollection` is deliberately not stubbed: live collections belong to
// `src/live.config.ts`, which the CMS does not read, and astro rejects one
// declared in a content config itself.
export type AllContentHelpersStubbed = AssertNever<
  Exclude<keyof typeof AstroContentConfig, "defineCollection" | "defineLiveCollection">
>;
