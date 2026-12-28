import { describe, expect, it } from "vitest";
import { z } from "astro/zod";
import { ContentValidationError } from "@/shared/diagnostics";
import {
  findFixedEntries,
  singletonEntry,
  type CollectionManifest,
  type CollectionManifestEntry,
} from "@/shared/types";
import { createCmsTools } from "@/shared/tools/catalog";
import { contentModel } from "@/shared/tools/content-model";
import { missingFixedEntries } from "@/integration/check-content";
import { client } from "virtual:astronaut-cms/server";
import { setConfig } from "@/client/lib/config";
import { collectionAt, entryAt, entryPath } from "@/client/lib/collections";
import { collectionSlug } from "@/shared/url";
import { resolveClientConfig } from "@/integration/resolve-config";
import { cmsConfigSchema } from "@/integration/config-schema";
import { globCollection, siteManifest } from "@tests/fixtures/collections";
import { TreeStorage, storageOptions } from "@tests/fixtures/storage";

const firma = globCollection("firma.yml", "src/content", {
  name: "firma",
  type: "data",
  fixedEntries: [{ id: "firma", format: "yml", path: "src/content/firma.yml", required: true }],
  schema: { type: "object", shape: { name: { type: "string" } } },
  label: "Company",
  description: "Master data of the company.",
});

const collections: CollectionManifest = { firma };

const i18n = { locales: ["en", "de"], defaultLocale: "de" };
const textsSource = {
  loaderType: "glob" as const,
  loaderPattern: "*/site.yaml",
  loaderBase: "src/content/texts",
  i18n,
};

const unreachable = () => Promise.reject(new Error("unreachable"));

describe("fixed collections", () => {
  it("recognizes literal filenames and leaves open patterns alone", () => {
    const main = (loaderPattern: string | string[] | null) =>
      findFixedEntries({ loaderType: "glob", loaderPattern, loaderBase: "", i18n: null })?.[0] ??
      null;

    expect(findFixedEntries(firma)).toEqual(firma.fixedEntries);
    expect(() => main(["about.md", "about.mdx"])).toThrow("same entry id");
    expect(main(["./site/About Us.md"])).toEqual({
      id: "site/about-us",
      required: true,
      format: "md",
      path: "site/About Us.md",
    });
    expect(main("team\\[2026\\].json")).toEqual({
      id: "team2026",
      required: true,
      format: "json",
      path: "team[2026].json",
    });

    for (const loaderPattern of ["**/*.md", "firma.{yml,json}", ["firma.yml", "!x.yml"], null]) {
      expect(main(loaderPattern)).toBeNull();
    }

    expect(
      findFixedEntries({ loaderType: "file", loaderPattern: null, loaderBase: null, i18n: null }),
    ).toBeNull();
  });

  it("are localized with one file per language, the default language's the main one", () => {
    const fixedEntries = findFixedEntries(textsSource);

    expect(fixedEntries).toMatchObject([
      { id: "en/site", required: false },
      { id: "de/site", required: true },
    ]);
    expect(singletonEntry({ ...firma, i18n, fixedEntries })?.id).toBe("de/site");
    expect(findFixedEntries({ ...textsSource, loaderPattern: "{de,en}/site.yaml" })).not.toBeNull();
    expect(findFixedEntries({ ...textsSource, loaderPattern: "*/*.yaml" })).toBeNull();
    expect(findFixedEntries({ ...textsSource, i18n: null })).toBeNull();
  });

  it("list, write and delete only their one entry", async () => {
    const store = new TreeStorage(storageOptions(collections));
    const entry = {
      data: { name: "Wolf" },
      body: "",
      format: "yml" as const,
      expectedVersion: "v1",
    };

    // The singleton's base holds other collections' files too.
    store.tree = ["src/content/firma.yml", "src/content/pages/home.mdx"];

    expect(await store.listEntries("firma")).toEqual([
      { id: "firma", collection: "firma", format: "yml", path: "src/content/firma.yml" },
    ]);

    await store.saveEntry("firma", "firma", entry);
    expect(store.written).toEqual(["src/content/firma.yml"]);

    await expect(store.saveEntry("firma", "other", entry)).rejects.toThrow(ContentValidationError);
    await expect(store.saveEntry("firma", "firma", { ...entry, format: "json" })).rejects.toThrow(
      ContentValidationError,
    );
    await expect(store.deleteEntry("firma", "firma", "v1")).rejects.toThrow(ContentValidationError);
  });

  it("offer agents their one id, and say what they are for", () => {
    const config = { media: client.media, contentI18n: null, collections, components: {} };
    const tool = createCmsTools({ call: unreachable, config });
    const schema = z.toJSONSchema(tool.writeEntry_firma!.inputSchema, { io: "input" });

    expect(schema).toMatchObject({
      properties: { id: { enum: ["firma"] }, format: { enum: ["yml"] } },
    });
    expect(contentModel(config).collections.firma).toMatchObject({
      label: "Company",
      description: "Master data of the company.",
      fixedEntries: ["firma"],
    });
  });

  it("of one file per language take only their languages, and need the default one", async () => {
    const texts: CollectionManifestEntry = {
      ...firma,
      ...textsSource,
      name: "texts",
      fixedEntries: findFixedEntries(textsSource),
    };
    const store = new TreeStorage(storageOptions({ texts }));
    const entry = {
      data: { name: "Wolf" },
      body: "",
      format: "yaml" as const,
      expectedVersion: null,
    };

    await store.saveEntry("texts", "en/site", entry);
    await expect(store.saveEntry("texts", "fr/site", entry)).rejects.toThrow(
      ContentValidationError,
    );
    await expect(store.deleteEntry("texts", "de/site", "v1")).rejects.toThrow(
      ContentValidationError,
    );
    expect(missingFixedEntries({ texts }, [], [])).toEqual({
      required: ['src/content/texts/de/site.yaml: missing from collection "texts".'],
      translations: ['src/content/texts/en/site.yaml: missing from collection "texts".'],
    });
  });

  it("requires every literal file, including translations, and protects their ids", async () => {
    const source = { ...textsSource, loaderPattern: ["de/a.md", "en/a.md", "de/b.md"] };
    const legal: CollectionManifestEntry = {
      ...firma,
      ...source,
      type: "content",
      name: "legal",
      fixedEntries: findFixedEntries(source),
    };
    const store = new TreeStorage(storageOptions({ legal }));
    const entry = {
      data: { name: "Privacy" },
      body: "",
      format: "md" as const,
      expectedVersion: null,
    };

    expect(singletonEntry(legal)).toBeUndefined();
    expect(missingFixedEntries({ legal }, [], [])).toMatchObject({
      required: source.loaderPattern.map(
        (path) => `src/content/texts/${path}: missing from collection "legal".`,
      ),
      translations: [],
    });

    await store.saveEntry("legal", "en/a", entry);
    expect(store.written).toEqual(["src/content/texts/en/a.md"]);
    await expect(store.saveEntry("legal", "en/b", entry)).rejects.toThrow(ContentValidationError);
    await expect(store.renameEntry("legal", "de/a", "de/b", "v1")).rejects.toThrow(
      ContentValidationError,
    );
    await expect(store.duplicateEntry("legal", "de/a", "de/b")).rejects.toThrow(
      ContentValidationError,
    );
    await expect(store.duplicateEntry("legal", "de/a", "en/a")).rejects.toThrow(
      ContentValidationError,
    );
    await expect(store.deleteEntry("legal", "en/a", "v1")).rejects.toThrow(ContentValidationError);

    const config = {
      media: client.media,
      contentI18n: i18n,
      collections: { legal },
      components: {},
    };
    const tools = createCmsTools({ call: unreachable, config });

    expect(z.toJSONSchema(tools.writeEntry_legal!.inputSchema, { io: "input" })).toMatchObject({
      properties: { id: { enum: ["de/a", "en/a", "de/b"] } },
    });
  });

  it("fail the build without their file", () => {
    expect(missingFixedEntries(collections, [], [])).toEqual({
      required: ['src/content/firma.yml: missing from collection "firma".'],
      translations: [],
    });
  });
});

it("addresses collections in lowercase and a singleton by its language alone, the default one at its collection", () => {
  const texts = {
    ...firma,
    ...textsSource,
    name: "texts",
    fixedEntries: findFixedEntries(textsSource),
  };

  setConfig({
    ...client,
    collections: { firma, texts, newsPage: { ...firma, name: "newsPage", fixedEntries: null } },
  });

  expect(entryPath("texts", "de/site")).toBe("");
  expect(entryPath("texts", "en/site")).toBe("en");
  expect(entryAt("texts", "en")).toBe("en/site");
  expect(entryAt("texts", "")).toBe("de/site");
  expect(entryPath("firma", "firma")).toBe("");
  expect(entryAt("firma", "")).toBe("firma");
  expect(entryPath("newsPage", "de/guides/intro")).toBe("de/guides/intro");
  expect(entryAt("newsPage", "de/guides/intro")).toBe("de/guides/intro");
  expect(collectionSlug("newsPage")).toBe("news-page");
  expect(collectionAt("news-page")).toBe("newsPage");
  expect(() => collectionAt("newsPage")).toThrow();
});

it("refuses collections that share an admin URL", () => {
  const options = cmsConfigSchema.parse({});
  const collections = { newsPage: firma, "news-page": firma };
  const manifest = siteManifest(collections);

  expect(() => resolveClientConfig(options, {}, false, manifest)).toThrow(
    "share the admin URL 'news-page'",
  );
});
