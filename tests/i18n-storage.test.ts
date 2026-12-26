import "@tests/fixtures/client";
import { expect, it, vi } from "vitest";

it("starts the admin and changes its language where storage is blocked", async () => {
  const blocked = () => {
    throw new Error("blocked");
  };

  vi.stubGlobal("sessionStorage", { getItem: blocked, setItem: blocked });
  vi.stubGlobal("document", { documentElement: {} });

  const { setUiLocale } = await import("@/client/i18n");

  expect(() => setUiLocale("de")).not.toThrow();
});
