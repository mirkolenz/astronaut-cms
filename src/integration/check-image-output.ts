import { statSync } from "node:fs";
import { join, relative } from "pathe";
import { globFiles } from "@/integration/glob-files";
import { inParallel } from "@/shared/parallel";
import { hashFile } from "@/server/storage/files";
import { isImagePath } from "@/shared/image-formats";

const size = (path: string) => statSync(path).size;
const hashed = (path: string) =>
  hashFile(path, "md5").then((digest): [string, string] => [digest, path]);

/**
 * Match by bytes even when Vite renamed a file. Only hash files with a possible match by size.
 * One of the `thumbnails` directory may equal an original that was made from the same image.
 */
export async function checkImageOutput(library: string, output: string, thumbnails?: string) {
  const sources = Map.groupBy(globFiles(library).filter(isImagePath), size);
  const files = globFiles(output, ({ parentPath, name }) => join(parentPath, name) === thumbnails);
  const sized = files.map((file): [string, number] => [file, size(file)]);
  const matching = sized.filter(([, bytes]) => sources.has(bytes));
  const outputs = matching.map(([file]) => file);
  const sizes = new Set(matching.map(([, bytes]) => bytes));
  const images = [...sources].flatMap(([bytes, paths]) => (sizes.has(bytes) ? paths : []));
  const [imageDigests, outputDigests] = await Promise.all([
    inParallel(images, hashed),
    inParallel(outputs, hashed),
  ]);
  const byDigest = new Map(imageDigests);
  const originals = outputDigests.flatMap(([digest, file]) => {
    const source = byDigest.get(digest);

    return source ? [`${relative(library, source)} -> ${relative(output, file)}`] : [];
  });

  if (originals.length) {
    throw new Error(
      `astronaut-cms: The build contains original repository images. Check unrendered image fields, raw URLs and on-demand imports.\n${originals.join("\n")}`,
    );
  }
}
