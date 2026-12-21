import { queryOptions, useMutation, useQuery } from "@tanstack/react-query";
import { call } from "@/client/lib/api";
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

export function useSaveEntry(collection: string, id: string) {
  return useMutation({
    mutationFn: (entry: SaveEntryRequest) => call("saveEntry", { collection, id, entry }),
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

export function useDeleteEntry(collection: string) {
  return useMutation({
    mutationFn: ({ id, expectedVersion }: { id: string; expectedVersion?: string }) =>
      call("deleteEntry", { collection, id, expectedVersion }),
  });
}

export function useRenameEntry(collection: string) {
  return useMutation({
    mutationFn: ({
      oldId,
      newId,
      expectedVersion,
    }: {
      oldId: string;
      newId: string;
      expectedVersion?: string;
    }) => call("renameEntry", { collection, id: oldId, newId, expectedVersion }),
  });
}

export function useDuplicateEntry(collection: string) {
  return useMutation({
    mutationFn: ({ sourceId, newId }: { sourceId: string; newId: string }) =>
      call("duplicateEntry", { collection, id: sourceId, newId }),
  });
}

export function useSource(collection: string) {
  return useQuery(sourceQuery(collection));
}

/** Saves the file of a source collection, which the editor then holds at its new version. */
export function useSaveSource(collection: string) {
  return useMutation({
    mutationFn: ({ content, expectedVersion }: { content: string; expectedVersion?: string }) =>
      call("saveSource", { collection, content, expectedVersion }),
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

// Both of these are invalidated exactly by every write, so the only thing a
// short window buys is a refetch on navigation, and they are the two most
// expensive reads the CMS makes. Not `Infinity`, because `behind` also moves
// when somebody else pushes to the default branch, which nothing here can know.
const CHANGESET_STALE_TIME = 30_000;

export function useBranchStatus() {
  return useQuery({
    queryKey: cmsKeys.branchStatus,
    queryFn: () => call("getStatus", {}),
    staleTime: CHANGESET_STALE_TIME,
  });
}

// The editor waits on a build, so it is polled while one runs, and more slowly
// while the host has yet to report one, which the server bounds. Any other
// state only moves with a write, which ages the query itself, so it is never
// refetched on its own.
const POLL: Partial<Record<Deployment["state"], number>> = { pending: 5_000, queued: 15_000 };

/** Where a deployment is visited: the draft branch's preview, or the site once published. */
function deploymentUrl(target: DeploymentTarget, branch: string | undefined): string | undefined {
  const { preview, site } = config.deployments;

  if (target === "production") return site ?? undefined;

  return preview && branch ? buildPreviewUrl(preview, branch) : undefined;
}

/**
 * Where a deployment stands and where it is visited, polled while it builds.
 * Only a deployment that can be visited is asked about at all.
 */
export function useDeployment(target: DeploymentTarget) {
  const url = deploymentUrl(target, useBranchStatus().data?.branch);
  const { data } = useQuery({
    queryKey: cmsKeys.deployment(target),
    queryFn: () => call("getDeployment", { target }),
    enabled: url !== undefined,
    staleTime: Infinity,
    refetchInterval: ({ state }) => (state.data && POLL[state.data.state]) || false,
  });

  return { url, deployment: data ?? undefined };
}

/**
 * The pending changeset: everything written since the last publish, whoever
 * wrote it. Every write ages it, so it refreshes on its own while an agent runs.
 */
export const changesQuery = queryOptions({
  queryKey: cmsKeys.changes,
  queryFn: () => call("getChanges", {}),
  staleTime: CHANGESET_STALE_TIME,
});

export function useChanges() {
  return useQuery(changesQuery);
}
