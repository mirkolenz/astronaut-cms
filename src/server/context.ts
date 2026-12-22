/** Everything one request is allowed to touch, so an operation cannot reach a credential or a store it did not earn. */
import { getSecret } from "astro:env/server";
import { client, server as serverConfig } from "virtual:astronaut-cms/server";
import { LocalObjectStore } from "virtual:astronaut-cms/local-storage";
import { join } from "pathe";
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
  /** One media library, resolved on first use since most requests never touch an object store. */
  media: (library: MediaLibraryId) => MediaBackend;
  /** The default branch's entries, which the live site is built from, opened on first use. */
  published: () => EntryReader;
  /** Another editor's draft, whether or not they still have one. */
  draft: (login: string) => EntryReader;
  /** Every other editor's draft, which a change outside the changeset may break as well. */
  drafts: () => Promise<{ login: string; reader: EntryReader }[]>;
}

/** The bucket in a build, and in a dev run the store's dev directory. */
function openObjectStore(): MediaBackend {
  const s3 = client.media.s3;

  if (!s3) throw new HttpError("No object-store media library is configured.", "notFound");

  const { storage } = serverConfig;

  if (s3.directory != null) {
    if (!LocalObjectStore || storage.type !== "local") {
      throw new Error("The dev directory is only available in `astro dev`.");
    }

    return new LocalObjectStore(join(storage.rootDir, s3.directory), s3);
  }

  // Only a dev run leaves the server without the store, and it took the branch above.
  if (!serverConfig.media) throw new Error("The object store is not configured for this server.");

  return ObjectStoreLibrary.open(serverConfig.media, s3, getSecret);
}

export function createContext(session: Session, byAssistant = false): RequestContext {
  const storage: StorageBase = createStorage(session, { byAssistant });
  let objectStore: MediaBackend | null = null;
  const media = (library: MediaLibraryId): MediaBackend =>
    library === "repo" ? storage : (objectStore ??= openObjectStore());

  storage.useMediaLibraries(media);

  let published: EntryReader | null = null;
  const draft = (login: string): EntryReader => createStorage(session, { login });

  return {
    session,
    storage,
    media,
    published: () => (published ??= createStorage(session, { published: true })),
    draft,
    drafts: async () =>
      (await storage.otherDrafts()).map((login) => ({ login, reader: draft(login) })),
  };
}
