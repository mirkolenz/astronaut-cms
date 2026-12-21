import { createHighlighterCore, type HighlighterCore } from "shiki/core";
import { expect, it, vi } from "vitest";
import { loadHighlighter } from "@/client/lib/highlighter";

vi.mock("shiki/core", () => ({ createHighlighterCore: vi.fn() }));

it("loads again after a failed first load", async () => {
  const create = vi.mocked(createHighlighterCore);

  create.mockRejectedValueOnce(new Error("offline"));
  create.mockResolvedValueOnce({ getLoadedLanguages: () => [] } as unknown as HighlighterCore);

  await expect(loadHighlighter("ansi")).rejects.toThrow("offline");
  await expect(loadHighlighter("ansi")).resolves.not.toBeNull();
});
