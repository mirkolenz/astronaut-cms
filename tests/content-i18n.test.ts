import { describe, expect, it } from "vitest";
import { joinLocale, splitLocale, translationsOf } from "@/shared/i18n";
import { cmsConfigSchema } from "@/integration/config-schema";
import {
  resolveClientConfig,
  resolveContentI18n,
  resolvePlatform,
} from "@/integration/resolve-config";
import { siteManifest } from "@tests/fixtures/collections";

const locales = ["en", "de"];

describe("locale ids", () => {
  it("splits and rejoins a localized id", () => {
    expect(splitLocale("de/guides/setup", locales)).toEqual({
      locale: "de",
      slug: "guides/setup",
    });
    expect(joinLocale("de", "guides/setup")).toBe("de/guides/setup");
  });

  it("leaves an id under an unknown first segment alone", () => {
    expect(splitLocale("guides/setup", locales)).toEqual({ locale: null, slug: "guides/setup" });
    expect(splitLocale("about", locales)).toEqual({ locale: null, slug: "about" });
  });

  it("reports the missing translations of an entry", () => {
    const ids = new Set(["en/about", "de/about", "en/team"]);

    expect(translationsOf(ids, "team", locales)).toEqual([
      { locale: "en", id: "en/team", exists: true },
      { locale: "de", id: "de/team", exists: false },
    ]);
  });
});

describe("resolveContentI18n", () => {
  it("inherits the site's locales, normalizing path/codes entries", () => {
    expect(
      resolveContentI18n(
        {},
        { defaultLocale: "en", locales: ["en", { path: "pt", codes: ["pt-BR"] }] },
      ),
    ).toEqual({ locales: ["en", "pt"], defaultLocale: "en" });
  });

  // Astro names the default by the *path* of a locale, which entry ids are built from.
  it("takes the default locale as the path its entries live under", () => {
    expect(
      resolveContentI18n(
        {},
        { defaultLocale: "english", locales: [{ path: "english", codes: ["en"] }] },
      ),
    ).toEqual({ locales: ["english"], defaultLocale: "english" });
  });

  // Only a localized collection needs lowercase paths, which loading the config checks.
  it("keeps the locale paths as astro names them", () => {
    expect(resolveContentI18n({}, { defaultLocale: "en-US", locales: ["en-US", "de"] })).toEqual({
      locales: ["en-US", "de"],
      defaultLocale: "en-US",
    });
  });

  it("speaks the language of the default locale's first code in the admin", () => {
    const astro = {
      defaultLocale: "deutsch",
      locales: [{ path: "deutsch", codes: ["de"] as [string] }],
    };
    const resolve = (i18n: typeof astro) =>
      resolveClientConfig(
        cmsConfigSchema.parse({}),
        { i18n },
        false,
        siteManifest(),
        resolvePlatform({}),
      ).locale;

    expect(resolve(astro)).toBe("de");
    expect(
      resolve({ defaultLocale: "zh_cn", locales: [{ path: "zh_cn", codes: ["zh_CN"] }] }),
    ).toBe("en");
  });

  it("stays off without an i18n config, and when explicitly disabled", () => {
    expect(resolveContentI18n({}, undefined)).toBeNull();
    expect(
      resolveContentI18n({ i18n: false }, { defaultLocale: "en", locales: ["en", "de"] }),
    ).toBeNull();
  });

  it("lets the CMS config override the site's locales", () => {
    expect(
      resolveContentI18n(
        { i18n: { locales: ["en", "fr"], defaultLocale: "en" } },
        { defaultLocale: "de", locales: ["de"] },
      ),
    ).toEqual({ locales: ["en", "fr"], defaultLocale: "en" });
  });

  it("rejects overridden locales without the site's default", () => {
    expect(() =>
      resolveContentI18n(
        { i18n: { locales: ["en", "fr"] } },
        { defaultLocale: "de", locales: ["de"] },
      ),
    ).toThrow('Content default locale "de" is not in the configured locales');
  });

  it("rejects an explicit default locale outside the configured languages", () => {
    expect(() =>
      resolveContentI18n({ i18n: { locales: ["en"], defaultLocale: "de" } }, undefined),
    ).toThrow('Content default locale "de" is not in the configured locales');
  });

  it("uses a CMS default locale literally when the site maps codes to paths", () => {
    expect(
      resolveContentI18n(
        { i18n: { locales: ["en"], defaultLocale: "en" } },
        { defaultLocale: "english", locales: [{ path: "english", codes: ["en"] }] },
      ),
    ).toEqual({ locales: ["en"], defaultLocale: "en" });
  });
});
