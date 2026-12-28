import { noop } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { PlatformError } from "@/client/lib/errors";
import { preload, queryClient } from "@/client/lib/query-client";

it("does not retry after a long wait", async () => {
  const queryFn = vi.fn(() => Promise.reject(new PlatformError(503, false, { retryAfter: 120 })));

  await queryClient.query({ queryKey: ["busy"], queryFn }).catch(noop);

  expect(queryFn).toHaveBeenCalledOnce();
});

it("does not preload again what failed", async () => {
  const queryFn = vi.fn(() => Promise.reject(new Error("missing")));

  preload({ queryKey: ["missing"], queryFn });
  await vi.waitFor(() => expect(queryClient.getQueryState(["missing"])?.status).toBe("error"));
  preload({ queryKey: ["missing"], queryFn });

  expect(queryFn).toHaveBeenCalledOnce();
});
