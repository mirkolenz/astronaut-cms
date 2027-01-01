import { mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { validateConfig } from "astro/config";
import type { Root } from "mdast";
import { join } from "pathe";
import { build } from "vite";
import { expect, it } from "vitest";
import { addMarkdownPlugin, bodyGuard } from "@/integration/markdown-processor";
import { validateBody } from "@/shared/body-validation";
import type { ComponentSchemaMap } from "@/shared/field-schema";

const note: ComponentSchemaMap = {
  Note: { props: { type: "object", shape: { size: { type: "number" } } } },
};

const defaultProcessor = async () =>
  (await validateConfig({}, process.cwd(), "build")).markdown.processor;

/** An entry and its path, below a linked directory as a site's content may be. */
function entry(name: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "bodies-")));

  writeFileSync(join(dir, name), "export default 1;");
  symlinkSync(dir, join(dir, "linked"));

  return { real: join(dir, name), linked: join(dir, "linked", name) };
}

it("fails on raw HTML that only the site's own parser sees, in the files of the CMS alone", async () => {
  const processor = await defaultProcessor();
  const { real, linked } = entry("post.md");

  // A site's own plugin may rely on content, which the trial of the check has none of.
  const before = ({ children: [first] }: Root) => {
    if (!first) throw new Error("Expected content");
  };

  addMarkdownPlugin(processor, { satteri: { name: "site", before }, unified: null });
  await bodyGuard([linked], note).install(processor);

  const { render } = await processor.createRenderer({});
  const body = "x<img src=b={ onerror=alert(1) >y";
  const at = (path: string) => render(body, { fileURL: pathToFileURL(path) });

  expect(validateBody(body, "md", {}).diagnostics).toEqual([]);
  await expect(at(linked)).rejects.toThrow("Raw HTML is not allowed");
  await expect(at(real)).rejects.toThrow("Raw HTML is not allowed");
  await expect(at("/site/other.md")).resolves.toHaveProperty("code");
});

it("fails on code in MDX that only the site's own parser sees, and on a body it never saw", async () => {
  const processor = await defaultProcessor();
  const { real, linked } = entry("post.mdx");
  const guard = bodyGuard([linked], note);

  await guard.install(processor);

  const renderer = await processor.createMdxRenderer?.(
    {},
    { optimize: false, srcDir: new URL("file:///site/src/"), sourcemap: false },
  );
  const compile = (body: string) => renderer?.process(body, real, {});
  // Stands in for the compilation, which leaves JavaScript.
  const bundle = () =>
    build({
      configFile: false,
      logLevel: "silent",
      plugins: [guard.plugin],
      build: { write: false, lib: { entry: real, formats: ["es"] } },
    });
  const hidden = "Open daily.[^1]\n[^1]:-\nexport const x = alert(1)\n";
  const valid = '{/* a */}\n\n<Note size={3} />\n\ntext {/* b */} <span class="c">d</span>\n';

  for (const body of [hidden, valid]) {
    expect(validateBody(body, "mdx", note).diagnostics).toEqual([]);
  }

  await expect(compile(hidden)).rejects.toThrow("Imports and exports are not allowed");
  await expect(bundle()).rejects.toThrow("without a check of its content");
  await expect(compile(valid)).resolves.toHaveProperty("code");
  await expect(bundle()).resolves.toBeDefined();
});

it("refuses a Markdown processor its check does not run in", async () => {
  const { createRenderer } = await defaultProcessor();
  const files = [entry("post.md").real];

  // Neither one the CMS does not know, nor one that no longer reads its plugins where the CMS adds them.
  for (const name of ["other", "satteri"]) {
    const processor = { name, options: {}, createRenderer };

    await expect(bodyGuard(files, {}).install(processor)).rejects.toThrow("cannot check content");
  }
});
