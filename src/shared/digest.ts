import type { FileChange } from "@/shared/types";

/** A hex SHA-256 of a string or bytes by native crypto, which a browser offers on secure origins only. */
export async function sha256(content: string | ArrayBuffer): Promise<string> {
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
  const hashed = await crypto.subtle.digest("SHA-256", bytes);

  return new Uint8Array(hashed).toHex();
}

/**
 * Names a changeset as a reviewer saw it, so publishing can refuse a changeset
 * that moved on after the review.
 */
export function changesetDigest(
  changes: readonly FileChange[],
  head?: string,
  base?: string,
): Promise<string> {
  const identities = changes
    .map(({ kind, path, previousPath, version, preReviewed }) =>
      JSON.stringify([kind, path, previousPath, version, preReviewed]),
    )
    .sort();

  return sha256(JSON.stringify([head, base, identities]));
}
