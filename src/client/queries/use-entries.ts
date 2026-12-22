import { hashKey, queryOptions, useMutation, useQuery } from "@tanstack/react-query";
import { call } from "@/client/lib/api";
import { PlatformError } from "@/client/lib/errors";
import { trimBody } from "@/shared/text-edits";
import { cmsKeys } from "@/client/lib/query-keys";
import { queryClient } from "@/client/lib/query-client";
import config from "@/client/lib/config";
import { buildPreviewUrl } from "@/client/lib/preview-url";
import type {
  Deployment,
  DeploymentTarget,
  EntryContent,
  SaveEntryRequest,
  SourceContent,
} from "@/shared/types";

// None of these mutations invalidates anything: what a write ages is stated once
// per operation in `lib/query-keys.ts` and applied by `call` itself, so the
// assistant and any agent reaching the same operations get it too.

// The query options are shared with the route loaders, which fetch them before
// a page renders so it never paints a placeholder first.

export const entriesQuery = (collection: string) =>
  queryOptions({
    queryKey: cmsKeys.entries(collection),
    queryFn: () => call("listEntries", { collection }),
  });

export const entryQuery = (collection: string, id: string) =>
  queryOptions({
    queryKey: cmsKeys.entry(collection, id),
    queryFn: () => call("getEntry", { collection, id }),
  });

export const fileLayoutQuery = (collection: string) =>
  queryOptions({
    queryKey: cmsKeys.fileLayout(collection),
    queryFn: () => call("getFileLayout", { collection }),
  });

export const sourceQuery = (collection: string) =>
  queryOptions({
    queryKey: cmsKeys.source(collection),
    queryFn: () => call("getSource", { collection }),
  });

export function useEntries(collection: string) {
  return useQuery({ ...entriesQuery(collection), enabled: !!collection });
}

/** A draft has no stored id yet and must not read an earlier entry from the cache. */
export function useEntry(collection: string, id: string | undefined, enabled = true) {
  return useQuery({
    ...entryQuery(collection, id ?? ""),
    enabled: enabled && !!id,
  });
}

/**
 * A save whose answer never came may have landed all the same. Rereading what it wrote tells,
 * and answers with its version where `landed` finds what was sent.
 */
async function confirmed<T extends { version?: string }>(
  save: Promise<{ version?: string }>,
  reread: () => Promise<T>,
  landed: (stored: T) => boolean,
): Promise<{ version?: string }> {
  try {
    return await save;
  } catch (error) {
    if (!(error instanceof PlatformError)) throw error;

    const stored = await reread().catch(() => undefined);

    if (!stored || !landed(stored)) throw error;

    return { version: stored.version };
  }
}

export function useSaveEntry(collection: string, id: string) {
  return useMutation({
    mutationFn: (entry: SaveEntryRequest) =>
      confirmed(
        call("saveEntry", { collection, id, entry }),
        () => call("getEntry", { collection, id }),
        // Keys are compared in any order, as a file keeps its own, and the server trims the body.
        (stored) =>
          hashKey([stored.data, stored.body]) === hashKey([entry.data, trimBody(entry.body)]),
      ),
    // The refetch the save triggered is still in flight, so the editor is given
    // the version its next save has to carry directly. Without it a second save
    // inside that window would look stale and be refused.
    onSuccess: ({ version }, saved) => {
      queryClient.setQueryData(
        cmsKeys.entry(collection, id),
        (current: EntryContent | undefined) =>
          current && {
            ...current,
            data: saved.data,
            body: saved.body,
            format: saved.format,
            ...(version && { version }),
          },
      );
    },
  });
}

/** Reorders a file collection, pending until the refetch it triggered has the new order and version. */
export function useReorderEntries(collection: string) {
  return useMutation({
    mutationFn: ({ ids, expectedVersion }: { ids: string[]; expectedVersion?: string }) =>
      call("reorderEntries", { collection, ids, expectedVersion }),
    onSuccess: () =>
      Promise.all(
        [cmsKeys.entries(collection), cmsKeys.fileLayout(collection)].map((queryKey) =>
          queryClient.refetchQueries({ queryKey }, { cancelRefetch: false }),
        ),
      ),
  });
}

export function useSource(collection: string) {
  return useQuery(sourceQuery(collection));
}

/** Saves the file of a source collection, which the editor then holds at its new version. */
export function useSaveSource(collection: string) {
  return useMutation({
    mutationFn: ({ content, expectedVersion }: { content: string; expectedVersion?: string }) =>
      confirmed(
        call("saveSource", { collection, content, expectedVersion }),
        () => call("getSource", { collection }),
        (stored) => stored.content === content,
      ),
    // As with an entry, the refetch the save triggered is still in flight.
    onSuccess: ({ version }, { content }) => {
      queryClient.setQueryData(
        cmsKeys.source(collection),
        (current: SourceContent | undefined) =>
          current && { ...current, content, ...(version && { version }) },
      );
    },
  });
}

/** The container's layout and version, which moves with every write to the file and is what the next reorder is based on. */
export function useFileLayout(collection: string) {
  return useQuery({ ...fileLayoutQuery(collection), enabled: !!collection });
}

// Changes can also arrive from another tab or another editor.
const CHANGESET_STALE_TIME = 30_000;

export const changesQuery = queryOptions({
  queryKey: cmsKeys.changes,
  queryFn: () => call("getChanges", {}),
  staleTime: CHANGESET_STALE_TIME,
});

export function useChanges(poll = false) {
  return useQuery({ ...changesQuery, refetchInterval: poll ? CHANGESET_STALE_TIME : false });
}

const POLL: Partial<Record<Deployment["state"], number>> = { pending: 5_000, queued: 15_000 };

/** A preview link belongs only to a successful build of the current draft. */
export function useDeployment(target: DeploymentTarget) {
  const changes = useChanges();
  const { preview, site } = config.deployments;
  const draft = target === "preview";
  const { branch, revision } = changes.data ?? {};
  let url = site ?? undefined;

  if (draft) url = preview && branch && revision ? buildPreviewUrl(preview, branch) : undefined;

  const query = useQuery({
    queryKey: cmsKeys.deployment(target, draft ? revision : undefined),
    queryFn: () => call("getDeployment", { target }),
    enabled: !!url,
    refetchInterval: ({ state }) => (state.data && POLL[state.data.state]) || false,
  });
  const current = !draft || (revision != null && query.data?.revision === revision);
  const deployment = current ? query.data : undefined;
  const unavailable = query.isError || (draft && changes.isError);
  // A refetch keeps showing what is known, so a poll does not flicker to a spinner.
  const checking = !deployment && (query.isFetching || (draft && changes.isFetching));
  const phase = unavailable
    ? "unverified"
    : checking
      ? "checking"
      : (deployment?.state ?? "unverified");

  const retry = () => {
    if (draft) void changes.refetch();
    if (url) void query.refetch();
  };

  return { url, phase, details: deployment?.url, retry };
}
