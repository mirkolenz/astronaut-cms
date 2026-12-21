import type { LfsObject } from "@/server/lfs";

declare global {
  interface Crypto {
    /** Workers only: a native hash that bytes are streamed into. */
    DigestStream?: new (
      algorithm: "SHA-256",
    ) => WritableStream<Uint8Array> & { readonly digest: Promise<ArrayBuffer> };
  }
}

/** A native SHA-256 fed chunk by chunk, since WebCrypto only takes the whole. */
function hasher() {
  if (crypto.DigestStream) {
    const stream = new crypto.DigestStream("SHA-256");
    const writer = stream.getWriter();

    return {
      update: (chunk: Uint8Array): Promise<void> => writer.write(chunk),
      async hex(): Promise<string> {
        await writer.close();

        return new Uint8Array(await stream.digest).toHex();
      },
    };
  }

  // Looked up rather than imported, which a Workers bundle without Node's modules would not resolve.
  const hash = process.getBuiltinModule("node:crypto").createHash("sha256");

  return {
    update: async (chunk: Uint8Array): Promise<void> => void hash.update(chunk),
    hex: async (): Promise<string> => hash.digest("hex"),
  };
}

/** The SHA-256 and length of a stream, hashed as it arrives, giving up past `maxBytes`. */
export async function sha256Stream(
  stream: ReadableStream<Uint8Array>,
  maxBytes = Infinity,
): Promise<LfsObject> {
  const hash = hasher();
  let size = 0;

  for await (const chunk of stream) {
    size += chunk.byteLength;

    if (size > maxBytes) break;

    await hash.update(chunk);
  }

  return { oid: await hash.hex(), size };
}
