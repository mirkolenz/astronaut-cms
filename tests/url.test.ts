import { expect, it } from "vitest";
import { isWithinPath } from "@/shared/url";

it("tells whether a URL path lies within a base, the root holding every path", () => {
  expect(isWithinPath("/admin", "/admin")).toBe(true);
  expect(isWithinPath("/admin/api/rpc", "/admin")).toBe(true);
  expect(isWithinPath("/administrator", "/admin")).toBe(false);
  expect(isWithinPath("/", "/")).toBe(true);
  expect(isWithinPath("/api/rpc", "/")).toBe(true);
});
