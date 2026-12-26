import "@tests/fixtures/client";
import { afterEach, expect, it, vi } from "vitest";
import { uploadMedia } from "@/client/lib/media";
import { apiFetch } from "@/client/lib/routes";

vi.mock("@/client/lib/routes", () => ({ apiFetch: vi.fn(), apiUrl: (path: string) => path }));

afterEach(() => {
  vi.useRealTimers();
});

// The server keeps none of a streamed file, so the browser sends it again.
it("sends an upload again after the wait the server asks for", async () => {
  vi.useFakeTimers();
  vi.mocked(apiFetch)
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "3" } }))
    .mockResolvedValueOnce(Response.json({ ok: true }));

  const file = new File(["png"], "a.png", { type: "image/png" });
  const upload = uploadMedia({ library: "repo", path: "a.png" }, file);

  await vi.waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(1));
  await vi.advanceTimersByTimeAsync(2000);
  expect(apiFetch).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(1000);
  await expect(upload).resolves.toMatchObject({ path: "a.png" });
  expect(apiFetch).toHaveBeenCalledTimes(2);
});
