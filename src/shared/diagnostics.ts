// A validation finding. Every finding blocks: a write that would leave content
// the site cannot build must not land, so there is no severity to distinguish
// and nothing that merely rides along with a successful write.

export interface Diagnostic {
  message: string;
  /** Path to the offending value, see {@link diagnosticPath}. */
  path?: string;
}

export const diagnostic = (message: string, path?: string): Diagnostic => ({ message, path });

/** The path to a key of the value at `path`, such as "items[0].title". */
export const childPath = (path: string, key: PropertyKey): string =>
  typeof key === "number" ? `${path}[${key}]` : path ? `${path}.${String(key)}` : String(key);

/** The path of keys to a value, as every diagnostic names one. */
export const diagnosticPath = (keys: readonly PropertyKey[]): string => keys.reduce(childPath, "");

/** A diagnostic as one line, led by the path to the offending value. */
export const formatDiagnostic = (d: Diagnostic): string =>
  d.path ? `${d.path}: ${d.message}` : d.message;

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
