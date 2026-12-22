import { describe, expect, it } from "vitest";
import { idIssue, libraryPathIssue, repoMediaWriteIssue, slugId } from "@/shared/validation";

describe("path validation", () => {
  it("names an entry id the way astro's glob loader does", () => {
    expect(slugId("Design-Systems-That-Last")).toBe("design-systems-that-last");
    expect(slugId("2026/über-uns")).toBe("2026/über-uns");
  });

  it("refuses a name too long for a file system", () => {
    expect(idIssue("ü".repeat(121))).toBe("length");
    expect(repoMediaWriteIssue(`${"a".repeat(240)}.jpg`)).toBe("length");
    expect(libraryPathIssue(`${"a".repeat(240)}.jpg`, null)).toBeNull();
  });

  it("refuses a library file name the library would not list", () => {
    expect(libraryPathIssue("photos/cat.jpg", [".jpg"])).toBeNull();
    expect(libraryPathIssue("photos/cat", [".jpg"])).toBe("type");
    expect(libraryPathIssue(".cat.jpg", null)).toBe("type");
    expect(libraryPathIssue("../cat.jpg", null)).toBe("segments");
  });
});
