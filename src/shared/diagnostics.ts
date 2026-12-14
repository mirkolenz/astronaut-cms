// A validation finding. Every finding blocks: a write that would leave content
// the site cannot build must not land, so there is no severity to distinguish
// and nothing that merely rides along with a successful write.

/**
 * The keys that lead to an offending value. A value in the body is led by a
 * label for its place there instead of a key, such as `<Hero> prop "src"`.
 */
export type DiagnosticPath = readonly (string | number)[];

export interface Diagnostic {
  message: string;
  path?: DiagnosticPath;
}

export const diagnostic = (message: string, path?: DiagnosticPath): Diagnostic => ({
  message,
  path,
});

/** A path of keys as Zod reports it, with its symbols, which no content holds, spelled out. */
export const diagnosticPath = (keys: readonly PropertyKey[]): DiagnosticPath =>
  keys.map((key) => (typeof key === "symbol" ? String(key) : key));

export const zodDiagnostics = (
  issues: readonly { message: string; path: readonly PropertyKey[] }[],
): Diagnostic[] => issues.map(({ message, path }) => diagnostic(message, diagnosticPath(path)));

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
