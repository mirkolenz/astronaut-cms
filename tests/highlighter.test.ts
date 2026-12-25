import { createHighlighterCore } from "shiki/core";
import { expect, it, vi } from "vitest";
import { loadHighlighter } from "@/client/lib/highlighter";

vi.mock("shiki/core", () => ({ createHighlighterCore: vi.fn() }));

it("loads again after a failed first load", async () => {
  const create = vi.mocked(createHighlighterCore, { partial: true });

  create.mockRejectedValueOnce(new Error("offline"));
  create.mockResolvedValueOnce({ getLoadedLanguages: () => [] });

  await expect(loadHighlighter("ansi")).rejects.toThrow("offline");
  await expect(loadHighlighter("ansi")).resolves.not.toBeNull();
});
