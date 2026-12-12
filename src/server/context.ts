/**
 * Everything one request is allowed to touch, assembled from the session it
 * carries. An operation receives this and nothing else, so it cannot reach a
 * credential, an environment variable or a store the request did not earn.
 */
import { getSecret } from "astro:env/server";
import { client, server as serverConfig } from "virtual:astronaut-cms/server";
import { S3Store, s3Credentials } from "@/media/s3-store";
import { ObjectStoreLibrary } from "@/server/media";
import { HttpError } from "@/server/errors";
import { createStorage } from "@/server/storage";
import type { EntryReader, MediaBackend, StorageBackend } from "@/server/storage/types";
import type { StorageBase } from "@/server/storage/base";
import type { Session } from "@/server/session";
import type { MediaLibraryId } from "@/shared/media";

export interface RequestContext {
  session: Session;
  storage: StorageBackend;
  /**
   * One media library: the repository backend itself, or the object store
   * configured beside it.
   *
   * Resolved on first use rather than per request: reaching an object store
   * means reading credentials, and most requests,
   * the assistant's above all, never touch media at all.
   */
  media: (library: MediaLibraryId) => MediaBackend;
  /** The default branch's entries, which the live site is built from, opened on first use. */
  published: () => EntryReader;
}

/**
 * The object store for this request: the bucket in a build, and in a dev run,
 * which never reaches the bucket, a second working-tree backend rooted at the
 * store's dev directory.
 */
function openObjectStore(session: Session): MediaBackend {
  const s3 = client.media.s3;

  if (!s3) throw new HttpError("No object-store media library is configured.", "notFound");

  if (s3.directory != null) return createStorage(session, "s3");

  // Only a dev run leaves the server without the store, and it took the branch above.
  if (!serverConfig.media) throw new Error("The object store is not configured for this server.");

  const store = new S3Store(serverConfig.media.s3, s3Credentials(getSecret));

  return new ObjectStoreLibrary(store, serverConfig.media, s3);
}

export function createContext(session: Session): RequestContext {
  const storage: StorageBase = createStorage(session);
  let objectStore: MediaBackend | null = null;
  const media = (library: MediaLibraryId): MediaBackend =>
    library === "repo" ? storage : (objectStore ??= openObjectStore(session));

  // A repository library *is* the storage backend; entry validation checks an
  // object-store reference against the store's own listing.
  storage.useMediaLibraries(media);

  let published: EntryReader | null = null;

  return {
    session,
    storage,
    media,
    published: () => (published ??= createStorage(session, "repo", true)),
  };
}
