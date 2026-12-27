import { Buffer } from "node:buffer";
import { createHash, hash } from "node:crypto";
import type { LfsObject } from "@/server/lfs";
import type { FileChange } from "@/shared/types";

/** The id git gives a blob of `content`. */
export function blobSha(content: string | Uint8Array): string {
  return createHash("sha1")
    .update(`blob ${Buffer.byteLength(content)}\0`)
    .update(content)
    .digest("hex");
}

/** Names the changeset as reviewed so publishing can refuse a draft that changed. */
export function changesetDigest(
  changes: readonly FileChange[],
  head?: string,
  base?: string,
): string {
  const identities = changes
    .map(({ kind, path, previousPath, version, preReviewed }) =>
      JSON.stringify([kind, path, previousPath, version, preReviewed]),
    )
    .sort();

  return hash("sha256", JSON.stringify([head, base, identities]));
}

/** The SHA-256 and length of a stream, hashed as it arrives, giving up past `maxBytes`. */
export async function sha256Stream(
  stream: ReadableStream<Uint8Array>,
  maxBytes = Infinity,
): Promise<LfsObject> {
  const digest = createHash("sha256");
  let size = 0;

  for await (const chunk of stream) {
    size += chunk.byteLength;

    if (size > maxBytes) break;

    digest.update(chunk);
  }

  return { oid: digest.digest("hex"), size };
}
