import { useCallback, useMemo } from "react";
import {
  noop,
  queryOptions,
  useMutation,
  useQueries,
  useQuery,
  type UseQueryResult,
} from "@tanstack/react-query";
import { call } from "@/client/lib/api";
import { arrangeEntries, fieldBatches, type EntryFields } from "@/shared/entry-listing";
import type { StoredEntryMeta } from "@/server/storage/types";
import { cmsKeys } from "@/client/lib/query-keys";
import { retryDelayOf } from "@/client/lib/errors";
import { queryClient } from "@/client/lib/query-client";
import { config } from "@/client/lib/config";
import { buildPreviewUrl } from "@/client/lib/preview-url";
import { errorCode } from "@/shared/errors";
import {
  entryFilePath,
  entryTitle,
  type Deployment,
  type DeploymentTarget,
  type EntryContent,
  type FileChange,
  type SaveEntryRequest,
  type SourceContent,
} from "@/shared/types";

// None of these mutations invalidates anything: what a write ages is stated once
// per operation in `lib/query-keys.ts` and applied by `call` itself, so the
// assistant and any agent reaching the same operations get it too.

// The query options are shared with the route loaders, which start them before
// a page renders, or already when its link is pointed at.

export const entriesQuery = (collection: string) =>
  queryOptions({
    queryKey: cmsKeys.entries(collection),
    queryFn: () => call("listEntries", { collection }),
  });

/** Every entry's fields read so far, a later read of an entry last. */
const readFields = (collection: string): EntryFields[] =>
  queryClient
    .getQueriesData<EntryFields[]>({ queryKey: cmsKeys.entryFields(collection) })
    .flatMap(([, data]) => data ?? []);

/** The fields of one batch of a listing, asking only for entries whose contents none was read from yet. */
export const fieldsQuery = (
  collection: string,
  batch: readonly StoredEntryMeta[],
  revision?: string,
) =>
  queryOptions({
    // An entry the listing names no blob of is only known by the revision it is read at.
    queryKey: cmsKeys.entryFields(
      collection,
      batch.map(({ id, blob = revision }) => ({ id, blob })),
    ),
    // Kept while an entry is edited, so its collection is titled at once on the way back,
    // but not for good, as every save of an entry makes another batch.
    gcTime: 60 * 60_000,
    queryFn: async () => {
      const held = new Map(
        readFields(collection).flatMap((field) =>
          field.blob ? [[`${field.id}\0${field.blob}`, field]] : [],
        ),
      );
      const kept = batch.flatMap(({ id, blob }) => held.get(`${id}\0${blob}`) ?? []);
      const known = new Set(kept.map(({ id }) => id));
      const ids = batch.flatMap(({ id }) => (known.has(id) ? [] : [id]));
      const read =
        ids.length > 0 ? await call("getEntryFields", { collection, ids, revision }) : [];

      return [...kept, ...read];
    },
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

/** The entries at once in the listing's order, their titles filling in a batch at a time, or only those read before unless `titled`. */
export function useEntries(collection: string, titled = true) {
  const listing = useQuery({ ...entriesQuery(collection), enabled: !!collection });
  const col = config.collections[collection];
  const { revision, entries } = listing.data ?? {};
  const batches = fieldBatches(col, entries ?? []);
  const fields = useQueries({
    queries: batches.map((batch) => ({
      ...fieldsQuery(collection, batch, revision),
      enabled: titled,
    })),
    combine: useCallback(
      (results: UseQueryResult<EntryFields[]>[]) => ({
        // Over what was read before, so a title stays while its entry is read again.
        read: [...readFields(collection), ...results.flatMap(({ data }) => data ?? [])],
        error: results.find(({ error }) => error)?.error ?? null,
        isLoading: results.some(({ isLoading }) => isLoading),
        retry: () =>
          Promise.all(results.filter(({ isError }) => isError).map(({ refetch }) => refetch())),
      }),
      [collection],
    ),
  });
  const arranged = batches.length > 0;
  const data = useMemo(
    () => (col && arranged && entries ? arrangeEntries(col, entries, fields.read) : entries),
    [col, arranged, entries, fields.read],
  );

  return {
    data,
    error: listing.error ?? (titled ? fields.error : null),
    isLoading: listing.isLoading || fields.isLoading,
    refetch: () => Promise.all([listing.refetch(), fields.retry()]),
  };
}

/** A draft has no stored id yet and must not read an earlier entry from the cache. */
export function useEntry(collection: string, id: string | undefined, enabled = true) {
  return useQuery({
    ...entryQuery(collection, id ?? ""),
    enabled: enabled && !!id,
    // An entry found missing stays so, or its page would load again whenever the tab is returned to.
    refetchOnWindowFocus: ({ state }) => errorCode(state.error) !== "notFound",
  });
}

export function useSaveEntry(collection: string, id: string) {
  return useMutation({
    mutationFn: (entry: SaveEntryRequest) => call("saveEntry", { collection, id, entry }),
    // The refetch the save triggered is still in flight, so the editor is given
    // the version its next save has to carry directly. Without it a second save
    // inside that window would look stale and be refused. A new file is cached
    // too, or its page would wait for it and drop what is typed meanwhile, but
    // not a record, which the server may give its id.
    onSuccess: async ({ version }, { data, body, format, createOnly }) => {
      const col = config.collections[collection];

      queryClient.setQueryData(
        cmsKeys.entry(collection, id),
        (current: EntryContent | undefined) => {
          const path =
            current?.path ??
            (col?.loaderType === "glob" ? entryFilePath(col, id, format) : undefined);

          return path === undefined
            ? undefined
            : { ...current, id, path, data, body, format, ...(version && { version }) };
        },
      );

      // The card of a new record stays until the listing has the one that takes its place.
      if (createOnly && col?.loaderType === "file") {
        void queryClient.query(entryQuery(collection, id)).catch(noop);
        await queryClient.refetchQueries(
          { queryKey: cmsKeys.entries(collection) },
          { cancelRefetch: false },
        );
        // Where that failed, it is listed as saved, dated so that the listing is read again.
        queryClient.setQueryData(
          entriesQuery(collection).queryKey,
          (listing) => {
            if (!listing || listing.entries.some((entry) => entry.id === id)) return undefined;

            const path = entryFilePath(col, id, format);
            const saved = { id, collection, format, path, title: entryTitle(data, col) };

            return { ...listing, entries: [...listing.entries, saved] };
          },
          { updatedAt: 0 },
        );
      }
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
  return useQuery(fileLayoutQuery(collection));
}

// Changes can also arrive from another tab or another editor.
const CHANGESET_STALE_TIME = 30_000;

export const changesQuery = queryOptions({
  queryKey: cmsKeys.changes,
  queryFn: () => call("getChanges", {}),
  staleTime: CHANGESET_STALE_TIME,
});

export function useChanges(poll = false) {
  return useQuery({
    ...changesQuery,
    // Paused while a rate limit lasts.
    refetchInterval: ({ state }) =>
      poll && Math.max(CHANGESET_STALE_TIME, retryDelayOf(state.error)),
  });
}

export const comparisonQuery = (digest: string, path: string) =>
  queryOptions({
    queryKey: [...cmsKeys.comparisons(digest), path],
    queryFn: () => call("getChangeDetail", { path, digest }),
    staleTime: Infinity,
    // The review counts these results, so they outlive the page.
    gcTime: Infinity,
  });

/** Which changes the editor has seen, by making them or by opening them, which loads the comparison. */
export function useReviewed(changes: readonly FileChange[], digest: string): boolean[] {
  return useQueries({
    queries: changes.map(({ path }) => ({ ...comparisonQuery(digest, path), enabled: false })),
    combine: (results) =>
      changes.map(({ preReviewed = false }, index) => preReviewed || !!results[index]?.isSuccess),
  });
}

const POLL: Partial<Record<Deployment["state"], number>> = { pending: 10_000, queued: 15_000 };

export const isBuilding = (state = ""): boolean => state in POLL;

export const deploymentQuery = (target: DeploymentTarget, revision?: string) =>
  queryOptions({
    queryKey: cmsKeys.deployment(target, revision),
    queryFn: async () => {
      const deployment = await call("getDeployment", { target });

      // The draft moved elsewhere, such as in another tab, and only its changes name the new revision.
      if (revision && deployment?.revision !== revision) {
        // A slow read goes on, since each poll would otherwise start it over.
        void queryClient.invalidateQueries({ queryKey: cmsKeys.changes }, { cancelRefetch: false });
      }

      return deployment;
    },
    refetchInterval: ({ state }) => {
      const interval = state.data && POLL[state.data.earlier ?? state.data.state];

      return interval ? Math.max(interval, retryDelayOf(state.error)) : false;
    },
  });

/** A preview link belongs only to a successful build of the current draft. */
export function useDeployment(target: DeploymentTarget) {
  const changes = useChanges();
  const { preview, site } = config.deployments;
  const draft = target === "preview";
  const { branch, revision } = changes.data ?? {};
  let url = site ?? undefined;

  if (draft) url = preview && branch && revision ? buildPreviewUrl(preview, branch) : undefined;

  const query = useQuery({
    ...deploymentQuery(target, draft ? revision : undefined),
    enabled: !!url,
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

  return { url, phase, earlier: deployment?.earlier, details: deployment?.url, retry };
}