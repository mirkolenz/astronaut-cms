/** Everything one request is allowed to touch, so an operation cannot reach a credential or a store it did not earn. */
import { getSecret } from "astro:env/server";
import { client, server as serverConfig } from "virtual:astronaut-cms/server";
import { LocalObjectStore } from "virtual:astronaut-cms/local-storage";
import { join } from "pathe";
import { ObjectStoreLibrary } from "@/server/media";
import { HttpError } from "@/server/errors";
import { createStorage } from "@/server/storage";
import type { EntryReader, MediaBackend } from "@/server/storage/types";
import type { StorageBase } from "@/server/storage/base";
import type { Session } from "@/server/session";
import type { MediaLibraryId } from "@/shared/media";

export interface RequestContext {
  session: Session;
  /** Whether an agent asks, the assistant or one over WebMCP, which may do less than its editor. */
  byAgent: boolean;
  storage: StorageBase;
  /** One media library, resolved on first use since most requests never touch an object store. */
  media: (library: MediaLibraryId) => MediaBackend;
  /** The entries as they are at `revision`, or as `storage` has them. Local storage tells only its `published` ones apart. */
  at: (revision?: string, published?: boolean) => EntryReader;
}

/** The bucket in a build, and in a dev run the store's dev directory. */
function openObjectStore({ local }: Session): MediaBackend {
  const s3 = client.media.s3;

  if (!s3) throw new HttpError("No object-store media library is configured.", "notFound");

  const { storage } = serverConfig;

  if (s3.directory != null) {
    if (!LocalObjectStore || !local || storage.type !== "local") {
      throw new Error("The dev directory is only available in `astro dev`.");
    }

    return new LocalObjectStore(local, join(storage.rootDir, s3.directory), s3);
  }

  // Only a dev run leaves the server without the store, and it took the branch above.
  if (!serverConfig.media) throw new Error("The object store is not configured for this server.");

  return ObjectStoreLibrary.open(serverConfig.media, s3, getSecret);
}

export function createContext(session: Session, byAgent: boolean): RequestContext {
  const storage = createStorage(session, { byAgent });
  let objectStore: MediaBackend | null = null;
  const media = (library: MediaLibraryId): MediaBackend =>
    library === "repo" ? storage : (objectStore ??= openObjectStore(session));

  storage.useMediaLibraries(media);

  return {
    session,
    byAgent,
    storage,
    media,
    at: (revision, published) =>
      revision === undefined ? storage : createStorage(session, { revision, published }),
  };
}
