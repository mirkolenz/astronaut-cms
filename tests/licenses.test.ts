import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { ADMIN_EXTERNALS, packageLicense } from "@/integration/licenses";
import { project } from "@tests/fixtures/project";

it("preserves Lucide's full notice including the Feather icons", async () => {
  expect(ADMIN_EXTERNALS).toContain("lucide-react");
  const dir = "node_modules/lucide-react";
  const license = await packageLicense(dir);

  expect(license.text).toEqual(await readFile(`${dir}/LICENSE`, "utf8"));
  expect(license.text).toContain("Lucide Icons and Contributors");
  expect(license.text).toContain("Cole Bemis");
});

it("reads a package whose manifest names its license as an object", async () => {
  const dir = project({
    "legacy/package.json": JSON.stringify({
      name: "legacy",
      version: "1.0.0",
      license: { type: "MIT" },
    }),
    "legacy/LICENSE": "MIT text",
  });

  await expect(packageLicense(`${dir}/legacy`)).resolves.toEqual({
    name: "legacy",
    version: "1.0.0",
    identifier: undefined,
    text: "MIT text",
  });
});
