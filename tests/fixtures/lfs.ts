import { createHash } from "node:crypto";
import type { LfsObject } from "@/server/lfs";

/** The LFS object `bytes` amount to, named as `git lfs` names it. */
export const lfsObject = (bytes: Uint8Array): LfsObject => ({
  oid: createHash("sha256").update(bytes).digest("hex"),
  size: bytes.byteLength,
});
