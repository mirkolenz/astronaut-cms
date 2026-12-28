import { client, loadCollections, server as serverConfig } from "virtual:astronaut-cms/server";
import { LocalStorage } from "virtual:astronaut-cms/local-storage";
import { GitHubStorage } from "@/server/storage/github";
import { GitLabStorage } from "@/server/storage/gitlab";
import type { StorageBase, StorageOptions } from "@/server/storage/base";
import { unreachable } from "@/shared/unreachable";
import type { Session } from "@/server/session";

/**
 * The backend for one request, constructed per request so no editor's token outlives it.
 * `revision` reads one commit, `published` what local storage has published, both only ever read.
 */
export function createStorage(
  session: Session,
  {
    published = false,
    byAssistant = false,
    revision,
  }: Pick<StorageOptions, "published" | "byAssistant" | "revision"> = {},
): StorageBase {
  const { storage } = serverConfig;
  const options: StorageOptions = {
    collections: client.collections,
    loadCollections,
    media: client.media,
    components: client.components,
    login: session.login,
    published,
    byAssistant,
    revision,
  };

  switch (storage.type) {
    case "github":
      return new GitHubStorage(storage, options, session.token);

    case "gitlab":
      return new GitLabStorage(storage, options, session.token);

    case "local":
      // Every build but a dev run resolves the module to a stub, so `node:fs` stays out,
      // and only the dev API has the branch that stands in for the repository.
      if (!LocalStorage || !session.local) {
        throw new Error("Local storage is only available in `astro dev`.");
      }

      return new LocalStorage(session.local, options);

    default:
      return unreachable(storage, "Unknown storage type");
  }
}
