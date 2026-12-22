import {
  client,
  components,
  loadCollections,
  server as serverConfig,
} from "virtual:astronaut-cms/server";
import { LocalObjectStore, LocalStorage } from "virtual:astronaut-cms/local-storage";
import { GitHubStorage } from "@/server/storage/github";
import { GitLabStorage } from "@/server/storage/gitlab";
import type { StorageBase, StorageOptions } from "@/server/storage/base";
import { unreachable } from "@/shared/unreachable";
import { mediaLibrary, type MediaLibraryId, type WorkingTreeLibrary } from "@/shared/media";
import type { Session } from "@/server/session";

/**
 * The backend for one request, constructed per request so no editor's token outlives it.
 * `published` reads the default branch, `login` another editor's draft, both only ever read.
 */
export function createStorage(
  session: Session,
  {
    library = "repo",
    published = false,
    login = session.login,
    byAssistant = false,
  }: {
    library?: MediaLibraryId;
    published?: boolean;
    login?: string;
    byAssistant?: boolean;
  } = {},
): StorageBase {
  const { storage } = serverConfig;
  const options: StorageOptions = {
    collections: client.collections,
    loadCollections,
    media: client.media,
    library: workingTreeLibrary(library),
    components,
    login,
    published,
    byAssistant,
  };

  switch (storage.type) {
    case "github":
      return new GitHubStorage(storage, options, session.token);

    case "gitlab":
      return new GitLabStorage(storage, options, session.token);

    case "local": {
      const Local = library === "repo" ? LocalStorage : LocalObjectStore;

      // Every build but a dev run resolves the module to a stub, so `node:fs` stays out.
      if (!Local) throw new Error("Local storage is only available in `astro dev`.");

      return new Local(storage, options);
    }

    default:
      return unreachable(storage, "Unknown storage type");
  }
}

/** The library served from the working tree or repository: the repository library, or the object store's dev stand-in. */
function workingTreeLibrary(id: MediaLibraryId): WorkingTreeLibrary {
  const library = mediaLibrary(client.media, id);

  if (library.directory == null) {
    throw new Error(`The ${id} media library is not kept in the project.`);
  }

  return { ...library, directory: library.directory };
}
