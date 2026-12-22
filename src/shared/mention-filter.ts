/**
 * A raw-text test for whether a content file may mention a target, which spares sending and parsing
 * the others. It may answer yes for a file that does not.
 */
import { basename } from "pathe";
import { isMedia, type Target } from "@/shared/references";

/** A character escape of HTML, a URL or a YAML, TOML or JSON string, behind which a name may hide. */
const ESCAPE = /\\|&#?\w+;|%[\da-f]{2}/i;

export const hasEscapes = (text: string): boolean => ESCAPE.test(text);

/** The longest plain run of a file name or id, which no line folding is likely to split. */
export function needleOf(target: Target): string {
  const name = isMedia(target) ? basename(target.path) : target.id;

  return name
    .normalize("NFC")
    .split(/[^\w./-]+/)
    .reduce((longest, run) => (run.length > longest.length ? run : longest));
}

/** Whether a text may mention one of `targets`, which an escaped one always may, for a parser to tell. */
export function mentionTest(targets: readonly Target[]): (text: string) => boolean {
  const needles = targets.map(needleOf);

  return (text) => hasEscapes(text) || needles.some((needle) => text.includes(needle));
}
