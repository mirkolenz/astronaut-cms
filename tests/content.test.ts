import { describe, expect, it, onTestFinished } from "vitest";
import { team } from "@tests/fixtures/astro-content";
import { orderEntries, sortKey } from "@/shared/types";
import {
  cacheKey,
  getLocalizedEntry,
  localizeEntries,
  pickLocale,
  resolveLocale,
  sortEntries,
} from "@/site/content";

const ids = (collection: string, ...list: string[]) =>
  sortEntries(list.map((id) => ({ id, collection, data: {} }))).map((entry) => entry.id);

// Astro's content store returns a collection sorted by id, so the order a
// collection declares is restored here, the same one the admin shows.
describe("sortEntries", () => {
  it("treats sort keys that cannot round-trip through JSON as missing", () => {
    for (const value of [Infinity, -Infinity, NaN, new Date(NaN)]) {
      expect(sortKey(value)).toBeUndefined();
    }

    expect(sortKey(new Date(0))).toBe(0);
    expect(sortKey(0)).toBe(0);
  });

  it("keeps astro's id order by default", () => {
    expect(ids("posts", "b", "10", "2")).toEqual(["10", "2", "b"]);
  });

  it("compares digit runs as numbers for natural order", () => {
    expect(ids("pages", "10", "b", "2")).toEqual(["2", "10", "b"]);
  });

  it("restores file order, with entries the file lacks last", () => {
    expect(ids("events", "a", "new", "b", "c")).toEqual(["b", "c", "a", "new"]);
  });

  // Astro loads a reference as an object, which the admin holds as its id.
  it("orders by the id of a reference, loaded or not", () => {
    const sorted = (author: (id: string) => unknown) =>
      orderEntries(
        [
          { id: "x", author: author("b") },
          { id: "y", author: author("a") },
        ],
        { by: "field", field: "author" },
        (entry) => entry.author,
      ).map((entry) => entry.id);

    expect(sorted((id) => id)).toEqual(["y", "x"]);
    expect(sorted((id) => ({ collection: "authors", id }))).toEqual(["y", "x"]);
  });

  it("compares a field's values naturally, with entries lacking one last", () => {
    const wines = Object.entries({ b: "10a", c: undefined, a: "10", d: "9" }).map(
      ([id, number]) => ({ id, collection: "wines", data: { number } }),
    );

    expect(sortEntries(wines).map((entry) => entry.id)).toEqual(["d", "a", "b", "c"]);
  });
});

const entries = ["de/about", "en/about", "de/news/a", "en/only"].map((id) => ({ id }));

describe("localized content", () => {
  it("shows each slug once, falling back to the default language", () => {
    expect(
      localizeEntries(entries, "en").map(({ entry, slug, isFallback }) => [
        entry.id,
        slug,
        isFallback,
      ]),
    ).toEqual([
      ["en/about", "about", false],
      ["de/news/a", "news/a", true],
      ["en/only", "only", false],
    ]);
  });

  it("finds one entry in a language, or the default language's", async () => {
    expect(await getLocalizedEntry("texts", "site", "en")).toMatchObject({
      entry: { id: "en/site" },
      isFallback: false,
    });
    expect(await getLocalizedEntry("texts", "legal", "en")).toMatchObject({
      entry: { id: "de/legal" },
      isFallback: true,
    });
    expect(await getLocalizedEntry("texts", "missing", "en")).toBeUndefined();
  });

  it("picks a localized value, falling back to the default language", () => {
    expect(pickLocale({ de: "Hallo", en: "Hello" }, "en")).toBe("Hello");
    expect(resolveLocale({ de: "Hallo" }, "en")).toEqual({
      value: "Hallo",
      locale: "de",
      isFallback: true,
    });
    expect(resolveLocale({ de: true, en: false }, "en")).toEqual({
      value: false,
      locale: "en",
      isFallback: false,
    });
    expect(() => pickLocale({}, "en")).toThrow("neither");
  });
});

// Astro detects a page's content edits only through its key.
describe("cacheKey", () => {
  const post = {
    collection: "posts",
    id: "a",
    data: { author: { collection: "team", id: "alice" } },
    digest: "d1",
  };

  it("follows references transitively, keyed by content where a loader sets no digest", async () => {
    onTestFinished(() => {
      team.bob.data.role = "Code";
    });

    const key = await cacheKey(post);

    expect(await cacheKey(post)).toBe(key);
    expect(await cacheKey({ ...post, digest: "d2" })).not.toBe(key);

    // Reached through alice, who bob mentors in turn.
    team.bob.data.role = "Ops";
    expect(await cacheKey(post)).not.toBe(key);
  });

  it("keys explicit dependencies, absent ones as absent", async () => {
    const key = await cacheKey(post);

    expect(await cacheKey(post, { collection: "team", id: "alice" })).toBe(key);
    expect(await cacheKey(post, { collection: "team", id: "carol" })).not.toBe(key);
  });
});
