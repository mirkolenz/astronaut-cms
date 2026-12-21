import { expect, it } from "vitest";
import { packageLicense } from "@/integration/licenses";
import { project } from "@tests/fixtures/project";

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
