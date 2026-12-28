import { describe, expect, it } from "vitest";
import { validateBody } from "@/shared/body-validation";
import { formatDiagnostic } from "@/shared/diagnostics";
import type { ComponentSchemaMap } from "@/shared/field-schema";
import { components } from "@tests/fixtures/user-config";

// Asset props on MDX components are plain strings in the schema, so a model can
// satisfy the tool's JSON Schema while pointing at an image that does not exist.
// The parser has to surface them for the caller to resolve against storage.
describe("validateBody", () => {
  it("reads reference-style images and allows HTML comments in Markdown", () => {
    const { diagnostics, images } = validateBody(
      "![x][a]\n\n<!-- more -->\n\n[a]: ./x.png\n",
      "md",
      components,
    );

    expect(diagnostics).toEqual([]);
    expect(images).toEqual(["./x.png"]);
    // CommonMark resolves a repeated label to its first definition.
    expect(
      validateBody("![x][a]\n\n[a]: ./one.png\n[a]: ./two.png\n", "md", components).images,
    ).toEqual(["./one.png"]);
    expect(
      validateBody("<!-- a --><script>x</script>\n", "md", components).diagnostics,
    ).toHaveLength(1);
  });

  // The component parses every prop, so an omitted one is not an explicit null.
  it("requires a nullable prop to be written", () => {
    const registry: ComponentSchemaMap = {
      Note: { props: { type: "object", shape: { text: { type: "string", nullable: true } } } },
    };

    expect(validateBody("<Note />", "mdx", registry).diagnostics).toMatchObject([
      { message: "This prop is required.", path: ['<Note> prop "text"'] },
    ]);
    expect(validateBody("<Note text={null} />", "mdx", registry).diagnostics).toEqual([]);
    expect(validateBody("<Note text={x} />", "mdx", registry).diagnostics).toHaveLength(1);
  });

  it.each([
    ["quoted", '<Figure src="/src/assets/hero.png" alt="Hero" />'],
    ["statically known expression", "<Figure src={'/src/assets/hero.png'} alt={`Hero`} />"],
  ])("reports %s asset props so their targets can be checked", (_, source) => {
    const { diagnostics, leaves } = validateBody(source, "mdx", components);

    expect(diagnostics).toEqual([]);
    expect(leaves).toEqual([
      { kind: "image", value: "/src/assets/hero.png", path: ['<Figure> prop "src"'] },
    ]);
  });

  // A build bundles only what this reports, so a child component's image has to
  // be found as surely as a top-level one's.
  it("reports asset props of nested child components", () => {
    const { diagnostics, leaves } = validateBody(
      '<Gallery>\n  <Tile src="/src/assets/tile.png" alt="Tile" />\n</Gallery>',
      "mdx",
      components,
    );

    expect(diagnostics).toEqual([]);
    expect(leaves).toEqual([
      { kind: "image", value: "/src/assets/tile.png", path: ['<Tile> prop "src"'] },
    ]);
  });

  it("refuses a prop only a runtime can produce", () => {
    const { diagnostics, leaves } = validateBody(
      "<Figure src={hero} alt={`Hero ${n}`} />",
      "mdx",
      components,
    );

    expect(diagnostics).toHaveLength(2);
    expect(leaves).toEqual([]);
  });

  // The build compiles a body into a module and runs it, so anything beyond
  // static props would be code a content write smuggles in.
  it("allows only components, class wrappers and safe URLs", () => {
    const allowed = [
      '{/* note */}\n\n<Figure src="/src/assets/hero.png" alt="Hero" />',
      '<div class="grid gap-4">\n\n[docs](/docs) and <span class="font-bold">[mail](mailto:a@b.c)</span>\n\n</div>',
    ];
    const refused = [
      'import Figure from "@/components/Figure.astro";',
      'import fs from "node:fs";',
      "export const x = await fetch('https://evil.example');",
      "{process.env.SECRET}",
      "Inline {globalThis.x} expression.",
      '<Figure src="/src/assets/hero.png" alt="Hero" {...props} />',
      '<div onClick={() => fetch("https://evil.example")} />',
      '<div onclick="alert(1)">x</div>',
      "<script>alert(1)</script>",
      '<iframe src="https://evil.example" />',
      '<Figure src="/src/assets/hero.png" alt="Hero" set:html="<script>alert(1)</script>" />',
      '<Figure src="/src/assets/hero.png" alt="Hero" __proto__={{ "set:html": "<script>alert(1)</script>" }} />',
      "[x](javascript:alert(1))",
      "[x](<java\tscript:alert(1)>)",
      // A table splits its cells before it reads code spans.
      "| a | b |\n| - | - |\n| `x | <img src='x' onerror='alert(1)' />` |",
    ];

    for (const body of allowed) {
      expect(validateBody(body, "mdx", components).diagnostics).toEqual([]);
    }

    for (const body of refused) {
      expect(validateBody(body, "mdx", components).diagnostics).not.toEqual([]);
    }
  });

  it("still reports schema violations in props", () => {
    const { diagnostics } = validateBody(
      '<Figure src="/src/assets/hero.png" />',
      "mdx",
      components,
    );

    expect(diagnostics).toEqual([
      { path: ['<Figure> prop "alt"'], message: "This prop is required.", schema: true },
    ]);
  });

  // An empty text is a value, as for the image that is decoration, and names no file.
  it("takes an explicit empty text, but no empty image", () => {
    const messages = (source: string) =>
      validateBody(source, "mdx", components).diagnostics.map(formatDiagnostic);

    expect(messages('<Figure src="/src/assets/hero.png" alt="" />')).toEqual([]);
    expect(messages('<Figure src="" alt="" />')).toEqual([expect.stringContaining('prop "src"')]);
  });
});

// A Markdown body renders raw HTML as is, so it gets no HTML at all.
describe("validateBody on markdown", () => {
  // Read without GFM, these are code spans and a link definition.
  it.each([
    "| a | b |\n| - | - |\n| `x | <img src=x onerror=alert(1)>` |",
    "a[^1]\n\n[^1]: <img src=x onerror=alert(1)>",
    "https://example.com/`<img src=x onerror=alert(1)>`",
  ])("refuses raw HTML only GFM reveals", (body) => {
    expect(validateBody(body, "md", components).diagnostics).toHaveLength(1);
  });

  it("refuses raw HTML and unsafe URLs", () => {
    expect(validateBody("[x](https://example.com)", "md", components).diagnostics).toEqual([]);
    expect(validateBody("<script>alert(1)</script>", "md", components).diagnostics).toHaveLength(1);
    expect(
      validateBody("[x]: javascript:alert(1)\n\n[y][x]", "md", components).diagnostics,
    ).toHaveLength(1);
  });
});
