import { statSync } from "node:fs";
import { relative } from "pathe";
import { globFiles } from "@/integration/glob-files";
import { inParallel } from "@/server/parallel";
import { hashFile } from "@/server/storage/files";
import { isImagePath } from "@/shared/image-formats";

const size = (path: string) => statSync(path).size;
const hashed = (path: string) =>
  hashFile(path, "md5").then((digest): [string, string] => [digest, path]);

/** Match by bytes even when Vite renamed a file. Only hash files with a possible match by size. */
export async function checkImageOutput(library: string, output: string) {
  const sources = Map.groupBy(globFiles(library, "**/*").filter(isImagePath), size);
  const sized = globFiles(output, "**/*").map((file): [string, number] => [file, size(file)]);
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
