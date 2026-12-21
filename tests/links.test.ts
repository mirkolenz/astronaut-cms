import { describe, expect, it } from "vitest";
import { fieldSchemaToZod } from "@/shared/field-to-zod";
import { zodToFieldSchema } from "@/shared/zod-to-field";
import { linkMarker } from "@/shared/cms-markers";
import { isAddress, isAllowedLink, isLinkLike, normalizeLink } from "@/shared/links";

// A component can render any string prop as an href, so a URL is only accepted
// where the schema declares one, and only one a visitor may safely follow.
describe("link policy", () => {
  it("allows only safe URLs in a link field", () => {
    for (const url of ["/contact", "#top", "../x", "https://a.b", "mailto:a@b.c", "tel:+491"]) {
      expect(isAllowedLink(url)).toBe(true);
    }

    for (const url of ["javascript:alert(1)", " JaVa\tScRiPt:x", "data:text/html,x", "ftp://a.b"]) {
      expect(isAllowedLink(url)).toBe(false);
    }
  });

  it("keeps relative paths, completes emails and refuses invalid addresses", () => {
    for (const [text, link] of [
      ["//example.org/page", undefined],
      ["\\\\example.org/page", undefined],
      ["www.example.org", "www.example.org"],
      [" example.com/a.pdf ", "example.com/a.pdf"],
      ["example.com:8080", undefined],
      ["https://example.com:8080", "https://example.com:8080"],
      ["archive.zip", "archive.zip"],
      ["photo.png", "photo.png"],
      ["a@b.de", "mailto:a@b.de"],
      ["hello world", undefined],
      ["", undefined],
      ["javascript:alert(1)", undefined],
    ])
      expect(normalizeLink(text!)).toBe(link);

    for (const link of ["/a b", "#top", "../x", "guide.md", "docs/page", "tel:+49 1", "http://a.b"])
      expect(normalizeLink(link)).toBe(link);
  });

  it("links a text only by an address pasted on it", () => {
    for (const text of ["https://a.b/x", "mailto:a@b.c"]) expect(isAddress(text)).toBe(true);

    for (const text of ["hello", "photo.png", "https://a.b/x is great", "javascript:alert(1)"])
      expect(isAddress(text)).toBe(false);
  });

  it("refuses plain text that would act as a link", () => {
    for (const text of [
      "https://a.b",
      "//evil.example",
      "\\\\evil.example",
      "mailto:a@b.c",
      "javascript: alert(1)",
      " DATA:text/html,x",
    ]) {
      expect(isLinkLike(text)).toBe(true);
    }

    for (const text of [
      "Hello",
      "Case study: Acme",
      "ISBN:978-3-16",
      "Re:Invent",
      "/contact",
      "10:30",
      "Data: what we collect",
    ]) {
      expect(isLinkLike(text)).toBe(false);
    }
  });

  it("enforces the policy through the lowered schemas", () => {
    const link = fieldSchemaToZod(zodToFieldSchema(linkMarker()));
    const text = fieldSchemaToZod({ type: "string" });
    const url = fieldSchemaToZod({ type: "string", format: "url" });

    expect(link.safeParse("/contact").success).toBe(true);
    expect(link.safeParse("javascript:alert(1)").success).toBe(false);
    expect(text.safeParse("https://a.b").success).toBe(false);
    expect(url.safeParse("javascript:alert(1)").success).toBe(false);
    expect(linkMarker().safeParse("javascript:alert(1)").success).toBe(false);
  });
});
