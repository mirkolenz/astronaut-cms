import { join } from "pathe";
import { client, server } from "virtual:astronaut-cms/server";
import { DevBranch, type ManagedContent } from "@/server/storage/dev-branch";

/** The branch `astro dev` opens on `rootDir` for `content`. */
export const devBranch = (rootDir: string, content: ManagedContent): Promise<DevBranch> =>
  DevBranch.open(rootDir, content, {
    blobRoute: "/cms/api/blob",
    builds: "on-demand",
    directory: join(rootDir, ".cache"),
  });

/** A dev server of the site's config on `rootDir`. */
export function devServer(rootDir: string): Promise<DevBranch> {
  server.storage = { type: "local", rootDir };

  return devBranch(rootDir, client);
}
