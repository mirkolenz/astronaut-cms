import { describe, expect, it } from "vitest";
import { entryPreviewUrl } from "@/client/lib/preview-url";

describe("entryPreviewUrl", () => {
  it("opens the entry's page on the deployment", () => {
    const base = "https://cms-alice--site.netlify.app";

    expect(entryPreviewUrl(base, "/blog/{id}/", "en/a b")).toBe(`${base}/blog/en/a%20b/`);
    expect(entryPreviewUrl(base, "/about/", "about")).toBe(`${base}/about/`);
  });
});
