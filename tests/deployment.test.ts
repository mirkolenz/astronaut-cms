import { describe, expect, it } from "vitest";
import { deploymentOf } from "@/server/storage/base";

describe("deploymentOf", () => {
  const head = { onRequest: false, date: 0 };
  const checks = [
    { name: "netlify/site/deploy-preview", state: "pending" as const },
    { name: "tests", state: "failure" as const, url: "https://log" },
    { name: "netlify/site-staging", state: "failure" as const },
  ];

  it("reduces the checks named by the status option, any failure first", () => {
    expect(deploymentOf(head, checks)).toEqual({ state: "failure", url: "https://log" });
    expect(deploymentOf(head, checks, "netlify/site")).toEqual({ state: "pending" });
  });

  // Without a report, a head built on request waits for an editor, and any other is queued for a while.
  it("tells an unreported head apart by how it is built and its age", () => {
    expect(deploymentOf({ ...head, onRequest: true }, [], undefined, 0)).toEqual({
      state: "idle",
    });
    expect(deploymentOf(head, [], undefined, 60_000)).toEqual({ state: "queued" });
    expect(deploymentOf(head, [], undefined, 10 * 60_000)).toEqual({ state: "unknown" });
  });
});
