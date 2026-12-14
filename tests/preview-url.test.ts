import { describe, expect, it } from "vitest";
import { entryPreviewLinks } from "@/client/lib/preview-url";

describe("entryPreviewLinks", () => {
  it("opens the entry's page on the deployment", () => {
    const base = "https://cms-alice--site.netlify.app";

    expect(entryPreviewLinks({ base, path: "/blog/{id}/", id: "en/a b" })[0]?.href).toBe(
      `${base}/blog/en/a%20b/`,
    );
    expect(entryPreviewLinks({ base, path: "/about/", id: "about" })[0]?.href).toBe(
      `${base}/about/`,
    );
    expect(entryPreviewLinks({ base, path: "/{locale}/", id: "about" })).toEqual([]);
    const locales = ["de", "en"];

    expect(
      entryPreviewLinks({
        base,
        path: "/{locale}/news/{slug}/",
        id: "de/a b",
        entryLocales: locales,
        siteLocales: locales,
      }),
    ).toEqual([{ locale: null, href: `${base}/de/news/a%20b/` }]);
    expect(
      entryPreviewLinks({
        base,
        path: "/{locale}/shop/{slug}/",
        id: "de/a b",
        siteLocales: locales,
      }),
    ).toEqual([
      { locale: "de", href: `${base}/de/shop/de/a%20b/` },
      { locale: "en", href: `${base}/en/shop/de/a%20b/` },
    ]);
  });
});
