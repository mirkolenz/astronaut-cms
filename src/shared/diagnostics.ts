// A validation finding. Every finding blocks: a write that would leave content
// the site cannot build must not land, so there is no severity to distinguish
// and nothing that merely rides along with a successful write.

import { z } from "astro/zod";

export const diagnosticSchema = z.object({
  message: z.string(),
  path: z
    .array(z.union([z.string(), z.number()]))
    .readonly()
    .optional(),
  /** Body paths are display labels and may coincide with field names. */
  body: z.literal(true).optional(),
  /** Set where the value breaks its field schema without words of the site's, which the admin then says in its own language. */
  schema: z.literal(true).optional(),
});

export type Diagnostic = z.infer<typeof diagnosticSchema>;

/**
 * The keys that lead to an offending value. A value in the body is led by a
 * label for its place there instead of a key, such as `<Hero> prop "src"`.
 */
export type DiagnosticPath = NonNullable<Diagnostic["path"]>;

/** Where the value of a component's prop is in a body. */
export const propPath = (component: string | null, prop: string): string =>
  `<${component}> prop "${prop}"`;

export function diagnostic(
  message: string,
  at?: DiagnosticPath | { path: DiagnosticPath; body?: true },
): Diagnostic {
  if (at && "path" in at) {
    const { path, body } = at;

    return { message, path, ...(body && { body }) };
  }

  return { message, path: at };
}

/** A path of keys as Zod reports it, with its symbols, which no content holds, spelled out. */
export const diagnosticPath = (keys: readonly PropertyKey[]): DiagnosticPath =>
  keys.map((key) => (typeof key === "symbol" ? String(key) : key));

// CMS checks have their own wording, even when the site installs an error map.
const cmsIssueWords = z.locales.en().localeError;

/** `schema` parsed against `value`, worded by the CMS. */
export const parseWithCmsWords = (schema: z.ZodType, value: unknown) =>
  schema.safeParse(value, { error: cmsIssueWords });

/** `isStock` tells a message of Zod or the CMS from one the site wrote, which is shown as it is. */
export const zodDiagnostics = (
  issues: readonly { message: string; path: readonly PropertyKey[] }[],
  isStock: (message: string) => boolean = () => true,
): Diagnostic[] =>
  issues.map(({ message, path }) => ({
    message,
    path: diagnosticPath(path),
    ...(isStock(message) && { schema: true }),
  }));

/** A path as it reads, such as "items[0].title". */
export const formatPath = (path: DiagnosticPath): string =>
  path.reduce<string>(
    (text, key) => (typeof key === "number" ? `${text}[${key}]` : text ? `${text}.${key}` : key),
    "",
  );

/** A diagnostic as one line, led by the path to the offending value. */
export const formatDiagnostic = (d: Diagnostic): string =>
  d.path?.length ? `${formatPath(d.path)}: ${d.message}` : d.message;

function report(diagnostics: Diagnostic[]): string {
  return `Validation failed:\n${diagnostics.map((d) => `- ${formatDiagnostic(d)}`).join("\n")}`;
}

/**
 * Refusal of a write that would leave content the site cannot build. Distinct
 * from an ordinary failure so callers can tell "this content is wrong" (worth
 * reporting back for correction) from "the write did not go through".
 */
export class ContentValidationError extends Error {
  readonly diagnostics: Diagnostic[];

  constructor(diagnostics: Diagnostic[]) {
    super(report(diagnostics));
    this.name = "ContentValidationError";
    this.diagnostics = diagnostics;
  }
}
