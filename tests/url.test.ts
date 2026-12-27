import { expect, it } from "vitest";
import { API_CALLBACK } from "@/shared/auth";
import { cmsPath, isWithinPath } from "@/shared/url";

it("tells whether a URL path lies within a base, the root holding every path", () => {
  expect(isWithinPath("/admin", "/admin")).toBe(true);
  expect(isWithinPath("/admin/api/rpc", "/admin")).toBe(true);
  expect(isWithinPath("/administrator", "/admin")).toBe(false);
  expect(isWithinPath("/", "/")).toBe(true);
  expect(isWithinPath("/api/rpc", "/")).toBe(true);
});

it.each([
  ["/", "ignore", "/api/callback"],
  ["/blog/cms", "always", "/blog/cms/api/callback/"],
  ["/blog/cms/", "never", "/blog/cms/api/callback"],
] as const)(
  "resolves the callback under %s with trailingSlash %s",
  (root, trailingSlash, expected) => {
    expect(cmsPath({ root, trailingSlash }, API_CALLBACK)).toBe(expected);
  },
);
