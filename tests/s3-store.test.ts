import { afterEach, describe, expect, it, vi } from "vitest";
import { cmsConfigSchema } from "@/integration/config-schema";
import { resolveMediaServer } from "@/integration/resolve-config";
import { S3Store } from "@/media/s3-store";

const SHA256 = "0123456789abcdef".repeat(4);
const credentials = { accessKeyId: "key", secretAccessKey: "secret" };
const target = {
  origin: "https://objects.example.com",
  bucket: "media",
  region: "auto",
};

afterEach(() => vi.restoreAllMocks());

describe("S3Store", () => {
  it("splits the bucket URL into the bucket and the key prefix", () => {
    const { media } = cmsConfigSchema.parse({
      media: { s3: { url: "https://s3.example.com/bucket/a%20b/c/", publicUrl: "https://cdn.x" } },
    });

    expect(resolveMediaServer(media)).toMatchObject({
      prefix: "a b/c/",
      s3: { origin: "https://s3.example.com", bucket: "bucket" },
    });
    expect(() =>
      cmsConfigSchema.parse({
        media: { s3: { url: "https://s3.example.com", publicUrl: "https://cdn.x" } },
      }),
    ).toThrow("bucket");
  });

  it("addresses the bucket path-style and reads XML keys", async () => {
    const fetcher = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        new Response(
          `<ListBucketResult xmlns="urn:s3"><Contents><Key><![CDATA[image<one>.png]]></Key><Size>7</Size></Contents><IsTruncated>false</IsTruncated></ListBucketResult>`,
        ),
      );

    const objects = await new S3Store(target, credentials).list("");
    const request = fetcher.mock.calls[0]?.[0];

    expect(request).toBeInstanceOf(Request);
    expect(request instanceof Request && new URL(request.url).pathname).toBe("/media");
    expect(objects).toEqual([{ key: "image<one>.png", size: 7 }]);
  });

  it("rejects an XML error within a successful copy response", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(`<s3:Error xmlns:s3="urn:s3"><s3:Code>InternalError</s3:Code></s3:Error>`),
    );

    await expect(new S3Store(target, credentials).copy("from.png", "to.png")).rejects.toThrow(
      "S3 copy of from.png to to.png failed",
    );
  });

  // An active type is served as a download, so the disposition is a term the
  // upload cannot drop without breaking the signature, and so is the cache policy.
  it("signs the disposition and cache policy into the upload", async () => {
    const { url, headers } = await new S3Store(target, credentials).presignUpload("icon.svg", {
      length: 3,
      sha256: SHA256,
      contentType: "image/svg+xml",
      attachment: true,
    });

    expect(headers).toMatchObject({
      "content-disposition": "attachment",
      "if-none-match": "*",
      "x-amz-checksum-sha256": "ASNFZ4mrze8BI0VniavN7wEjRWeJq83vASNFZ4mrze8=",
    });
    const signed = new URL(url).searchParams.get("X-Amz-SignedHeaders");

    expect(signed).toContain("content-disposition");
    expect(signed).toContain("cache-control");
    expect(signed).toContain("x-amz-checksum-sha256");
  });

  it("infers the signing region from the host when none is set", async () => {
    const { region: _, ...regionless } = target;
    const store = new S3Store(
      { ...regionless, origin: "https://s3.eu-central-1.amazonaws.com" },
      credentials,
    );
    const { url } = await store.presignUpload("photo.png", {
      length: 7,
      sha256: SHA256,
      contentType: "image/png",
      attachment: false,
    });

    expect(new URL(url).searchParams.get("X-Amz-Credential")).toMatch(
      /\/eu-central-1\/s3\/aws4_request$/,
    );
  });
});
