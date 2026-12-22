import { describe, expect, it } from "vitest";
import { deploymentOf } from "@/server/storage/base";

describe("deploymentOf", () => {
  const head = { date: 0 };
  const checks = [
    { name: "netlify/site/deploy-preview", state: "pending" as const },
    { name: "tests", state: "failure" as const, url: "https://log" },
    { name: "netlify/site-staging", state: "failure" as const },
  ];

  it("reduces the checks named exactly, any failure first", () => {
    expect(deploymentOf(head, checks, ["tests"])).toEqual({
      state: "failure",
      url: "https://log/",
    });
    expect(deploymentOf(head, checks, ["netlify/site/deploy-preview"])).toEqual({
      state: "pending",
    });
    expect(deploymentOf(head, checks, ["netlify/site"], 60_000)).toEqual({ state: "queued" });
  });

  it("queues an unreported head for a while", () => {
    expect(deploymentOf(head, [], [], 60_000)).toEqual({ state: "queued" });
    expect(deploymentOf(head, [], [], 10 * 60_000)).toEqual({ state: "unknown" });
  });
});
