import { expect, it } from "vitest";
import { sha256Stream } from "@/server/digest";

// As `echo hello | sha256sum` names it.
it("hashes and measures a stream as it arrives", async () => {
  await expect(sha256Stream(new Blob(["hel", "lo\n"]).stream())).resolves.toEqual({
    oid: "5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03",
    size: 6,
  });
});
