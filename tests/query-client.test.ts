import { expect, it, vi } from "vitest";
import { PlatformError } from "@/client/lib/errors";
import { preload } from "@/client/lib/query-client";

it("does not hold a page back for a long wait", async () => {
  const queryFn = vi.fn(() => Promise.reject(new PlatformError(503, false, { retryAfter: 120 })));

  await preload({ queryKey: ["busy"], queryFn });

  expect(queryFn).toHaveBeenCalledOnce();
});
