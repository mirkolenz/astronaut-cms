import { describe, expect, it } from "vitest";
import { planSync } from "@/cli/media-sync";
import { devMediaRewrite } from "@/integration/dev-media";
import { s3Media } from "@tests/fixtures/media";

describe("planSync", () => {
  const source = new Map([
    ["new.png", { size: 1 }],
    ["same.png", { size: 2, md5: "a" }],
    ["changed.png", { size: 2, md5: "b" }],
  ]);
  const target = new Map([
    ["same.png", { size: 2 }],
    ["changed.png", { size: 2, md5: "c" }],
    ["stale.png", { size: 3 }],
  ]);

  // Additive unless asked: a differing file is reported, nothing is deleted,
  // and equal sizes without digests to compare prove nothing.
  it("copies what is missing and leaves the rest", () => {
    expect(planSync(source, target, { overwrite: false, delete: false })).toEqual({
      copy: ["new.png"],
      replace: [],
      conflicts: ["changed.png"],
      unverified: ["same.png"],
      remove: [],
    });
  });

  it("replaces and deletes when asked", () => {
    expect(planSync(source, target, { overwrite: true, delete: true })).toEqual({
      copy: ["new.png"],
      replace: ["changed.png", "same.png"],
      conflicts: [],
      unverified: [],
      remove: ["stale.png"],
    });
  });
});

// Dev never reaches the bucket, so a markdown reference to it renders from the dev directory.
it("points a markdown reference into the dev directory", () => {
  const rewrite = devMediaRewrite(s3Media(".astronaut-cms/s3"), "/site", "/");
  const file = "/site/src/content/blog/post.md";

  expect(rewrite({ type: "image", url: "https://cdn.example.com/a%20b.png" }, file)).toBe(
    "./../../../.astronaut-cms/s3/a b.png",
  );
  expect(
    rewrite({ type: "link", url: "https://cdn.example.com/doc.pdf", children: [] }, file),
  ).toBe("/.astronaut-cms/s3/doc.pdf");
  expect(rewrite({ type: "image", url: "https://elsewhere.example/a.png" }, file)).toBeNull();
});
