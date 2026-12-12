/**
 * The git config file format (https://git-scm.com/docs/git-config#_syntax), as
 * `.lfsconfig` uses it. Includes are not followed, as `git config -f` does not.
 */

const ESCAPES: Record<string, string> = { n: "\n", t: "\t", b: "\b", "\\": "\\", '"': '"' };

/** `[section]`, `[section.sub]` or `[section "sub"]`, a backslash escaping any character of `sub`. */
const SECTION = /\[([A-Za-z0-9.-]+)[ \t]*(?:\]|"((?:\\[^\n]|[^"\\\n])*)"\])/y;
const VARIABLE = /[A-Za-z][A-Za-z0-9-]*/y;

/**
 * The value of every variable of a config file by its canonical name: section
 * and variable lowercased, a subsection kept as written, the last assignment
 * winning. A variable without `=` is null, which git reads as true. A malformed
 * file throws, as git refuses it.
 */
export function parseGitConfig(text: string): Map<string, string | null> {
  const values = new Map<string, string | null>();
  let section: string | null = null;
  let i = 0;

  const fail = (): never => {
    throw new Error(`Bad config line ${text.slice(0, i).split("\n").length}.`);
  };
  const skipBlanks = (): void => {
    while (text[i] === " " || text[i] === "\t") i++;
  };
  const skipLine = (): void => {
    while (i < text.length && text[i] !== "\n") i++;
  };
  const atLineEnd = (): boolean =>
    i >= text.length || text[i] === "\n" || (text[i] === "\r" && text[i + 1] === "\n");
  /** The match of a sticky `pattern` at the cursor, which it moves past it. */
  const take = (pattern: RegExp): RegExpExecArray => {
    pattern.lastIndex = i;
    const match = pattern.exec(text) ?? fail();
    i = pattern.lastIndex;

    return match;
  };

  const readValue = (): string => {
    let value = "";
    let blanks = "";
    let quoted = false;

    for (;;) {
      if (atLineEnd()) {
        if (quoted) fail();

        return value;
      }

      const char = text[i++] ?? "";

      if (!quoted && (char === "#" || char === ";")) {
        skipLine();

        return value;
      }

      // Held back until something follows, so trailing blanks are dropped.
      if (!quoted && (char === " " || char === "\t")) {
        blanks += char;
        continue;
      }

      value += blanks;
      blanks = "";

      if (char === '"') {
        quoted = !quoted;
      } else if (char === "\\") {
        if (text[i] === "\r") i++;

        if (text[i] === "\n") {
          i++;
          continue;
        }

        value += ESCAPES[text[i++] ?? ""] ?? fail();
      } else {
        value += char;
      }
    }
  };

  while (i < text.length) {
    skipBlanks();
    const char = text[i];

    if (char === "\n" || char === "\r") {
      i++;
    } else if (char === "#" || char === ";") {
      skipLine();
    } else if (char === "[") {
      const [, name = "", subsection] = take(SECTION);

      section =
        name.toLowerCase() +
        (subsection === undefined ? "" : `.${subsection.replace(/\\(.)/g, "$1")}`);
    } else {
      if (!section) fail();

      const [name] = take(VARIABLE);
      let value: string | null = null;

      skipBlanks();

      if (text[i] === "=") {
        i++;
        skipBlanks();
        value = readValue();
      } else if (text[i] === "#" || text[i] === ";") {
        skipLine();
      } else if (!atLineEnd()) {
        fail();
      }

      values.set(`${section}.${name.toLowerCase()}`, value);
    }
  }

  return values;
}
