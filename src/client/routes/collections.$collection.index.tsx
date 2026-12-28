import { useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, File, Folder } from "lucide-react";
import { Link, Navigate, createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  entriesQuery,
  entryQuery,
  sourceQuery,
  useEntries,
  useEntry,
} from "@/client/queries/use-entries";
import { preload } from "@/client/lib/query-client";
import { NewEntryDialog } from "@/client/components/new-entry-dialog";
import { FileCollectionEditor } from "@/client/components/file-collection-editor";
import { EntriesError } from "@/client/components/entries-error";
import { ListSkeleton } from "@/client/components/list-skeleton";
import { PageHeader } from "@/client/components/page-header";
import {
  collectionDescription,
  collectionKind,
  collectionLabel,
  entryLabel,
  matchesEntry,
} from "@/client/lib/collections";
import { SearchInput } from "@/client/components/search-input";
import { entryLink, folderSearch, listDirectory, validateDirSearch } from "@/client/lib/entry-tree";
import { EditorSkeleton } from "@/client/components/editor-skeleton";
import { EntryEditor, entryKey } from "@/client/components/entry-editor";
import { joinLocale, localeLabel, localeOf, splitLocale } from "@/shared/i18n";
import { browseLocation, countIn, useCollectionI18n } from "@/client/lib/content-i18n";
import { LocaleTabs, TranslationStatus } from "@/client/components/locale-tabs";
import {
  compareIds,
  DEFAULT_SORT,
  singletonEntry,
  type EntryFormat,
  type EntryMeta,
} from "@/shared/types";
import { SourceCollectionEditor } from "@/client/components/source-collection-editor";
import { Button } from "@/client/components/ui/button";
import { Badge } from "@/client/components/ui/badge";
import { config } from "@/client/lib/config";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@/client/components/ui/item";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/client/components/ui/empty";

export const Route = createFileRoute("/collections/$collection/")({
  loader: ({ params: { collection } }) => {
    const kind = collectionKind(collection);
    const singleton = singletonEntry(config.collections[collection]);

    // A source collection has no entries, only its file.
    if (kind === "source") return preload(sourceQuery(collection));

    preload(entriesQuery(collection));

    if (singleton) preload(entryQuery(collection, singleton.id));
  },
  component: CollectionRoute,
  validateSearch: validateDirSearch,
});

/** A source collection's file, or the entries of any other collection. */
function CollectionRoute() {
  const { collection } = Route.useParams();

  return collectionKind(collection) === "source" ? (
    <SourceCollectionEditor key={collection} collection={collection} />
  ) : (
    <CollectionPage />
  );
}

/** Loads the entries once for every kind of collection with entries, which each start fresh per collection. */
function CollectionPage() {
  const { t } = useTranslation();
  const { collection } = Route.useParams();
  const { data: entries, layout, version, error, refetch } = useEntries(collection);
  // A localized singleton opens the default language.
  const singleton = singletonEntry(config.collections[collection]);

  const failure = error && (
    <EntriesError className="mb-4 shrink-0" error={error} onRetry={() => void refetch()} />
  );

  // Only entries that never loaded are replaced by the failure, a failed refetch keeps them.
  if (!entries) {
    return (
      <>
        <PageHeader
          title={collectionLabel(collection)}
          description={
            collectionDescription(collection) ?? (!singleton && t(($) => $.editors.loading))
          }
        />
        {failure || (singleton ? <EditorSkeleton /> : <ListSkeleton />)}
      </>
    );
  }

  if (singleton) {
    return (
      <SingletonEditor
        key={entryKey(collection, singleton.id)}
        collection={collection}
        entryId={singleton.id}
        format={singleton.format}
        listed={entries.some((entry) => entry.id === singleton.id)}
      />
    );
  }

  return (
    <>
      {failure}
      {collectionKind(collection) === "file" ? (
        <FileCollectionEditor
          key={collection}
          collection={collection}
          entries={entries}
          layout={layout}
          version={version}
        />
      ) : (
        <GlobCollectionPage key={collection} collection={collection} entries={entries} />
      )}
    </>
  );
}

/** A singleton, edited at its collection's URL, as a draft until its file exists. */
function SingletonEditor({
  collection,
  entryId,
  format,
  listed,
}: {
  collection: string;
  entryId: string;
  format: EntryFormat;
  listed: boolean;
}) {
  const { data } = useEntry(collection, listed ? entryId : undefined);
  const [openedAsDraft] = useState(!listed);
  // A saved draft lasts until its file is loaded, or the editor would start over in between
  // and lose the body.
  const isDraft = !listed || (openedAsDraft && !data);

  return (
    <EntryEditor
      collection={collection}
      entryId={entryId}
      newFormat={isDraft ? format : undefined}
    />
  );
}

function GlobCollectionPage({ collection, entries }: { collection: string; entries: EntryMeta[] }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { dir = "" } = Route.useSearch();
  const collectionInfo = config.collections[collection];
  const [showNewDialog, setShowNewDialog] = useState(false);
  const i18n = useCollectionI18n(collection, entries);
  const locales = i18n?.locales ?? [];
  const { activeLocale, subDir, browseDir } = browseLocation(i18n, dir);

  const [search, setSearch] = useState("");
  const sort = collectionInfo?.sort ?? DEFAULT_SORT;
  const { folders, files } = useMemo(() => {
    const listed: Pick<EntryMeta, "id" | "format" | "title">[] =
      collectionInfo?.fixedEntries ?? entries;

    if (search.trim()) {
      return {
        folders: [],
        files: listed.filter(
          (entry) =>
            (!browseDir || entry.id.startsWith(browseDir + "/")) && matchesEntry(entry, search),
        ),
      };
    }

    return listDirectory(listed, browseDir, (entry) => entry.id, compareIds(sort));
  }, [collectionInfo, entries, browseDir, sort, search]);
  // Entries outside every language folder, listed at the root to be moved or deleted.
  const stray = useMemo(
    () =>
      i18n && !subDir
        ? entries.filter(
            (entry) => localeOf(entry.id, i18n.locales) === null && matchesEntry(entry, search),
          )
        : [],
    [entries, i18n, subDir, search],
  );
  const isEmpty = folders.length === 0 && files.length === 0 && stray.length === 0;
  // A folder lasts as long as an entry in it, in any language.
  const isGone =
    subDir !== "" &&
    !(collectionInfo?.fixedEntries ?? entries).some((entry) =>
      splitLocale(entry.id, locales).slug.startsWith(`${subDir}/`),
    );

  // The header counts what the active language actually holds, so a half-translated
  // collection never reports one inflated total across all of them.
  const localeCount = i18n && activeLocale ? countIn(i18n, activeLocale) : entries.length;

  // Nothing is written yet: the editor holds the new entry until its first save,
  // so an abandoned one leaves no invalid file behind.
  const handleCreate = (id: string, format: EntryFormat, title?: string) => {
    setShowNewDialog(false);
    void navigate({
      ...entryLink(collection, id),
      search: { new: format },
      state: { title },
    });
  };

  if (isGone) {
    return (
      <Navigate
        to="/collections/$collection"
        params={{ collection }}
        search={folderSearch(dir)}
        replace
      />
    );
  }

  return (
    <div className="-m-1 min-h-0 flex-1 overflow-auto p-1">
      <PageHeader
        title={collectionLabel(collection)}
        description={
          collectionDescription(collection) ??
          t(($) => $.collection.entries, { count: localeCount })
        }
        actions={
          <>
            {activeLocale && (
              <LocaleTabs
                collection={collection}
                tabs={locales.map((locale) => ({ locale, dir: joinLocale(locale, subDir) }))}
                active={activeLocale}
              />
            )}
            {!collectionInfo?.fixedEntries && (
              <Button onClick={() => setShowNewDialog(true)}>
                {t(($) => $.collection.newEntry)}
              </Button>
            )}
          </>
        }
      />

      {entries.length > 0 && (
        <SearchInput
          label={t(($) => $.collection.search)}
          value={search}
          onChange={setSearch}
          className="mb-4"
        />
      )}

      {isEmpty ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <File />
            </EmptyMedia>
            <EmptyTitle>
              {search.trim()
                ? t(($) => $.editors.nothingFound)
                : activeLocale
                  ? t(($) => $.i18n.noEntriesInLanguage, { language: localeLabel(activeLocale) })
                  : t(($) => $.collection.noEntries)}
            </EmptyTitle>
          </EmptyHeader>
        </Empty>
      ) : (
        <ItemGroup className="gap-2">
          {folders.map((folder) => (
            <div key={folder.path} role="listitem">
              <Item
                variant="outline"
                render={
                  <Link
                    to="/collections/$collection"
                    params={{ collection }}
                    search={{ dir: folder.path }}
                  />
                }
              >
                <ItemMedia variant="icon" className="text-muted-foreground">
                  <Folder />
                </ItemMedia>
                <ItemContent>
                  <ItemTitle>{folder.name}</ItemTitle>
                </ItemContent>
                <ItemActions>
                  <ChevronRight className="size-4 text-muted-foreground" />
                </ItemActions>
              </Item>
            </div>
          ))}
          {files.map((entry) => (
            <EntryItem
              key={entry.id}
              collection={collection}
              entry={entry}
              draft={Boolean(
                collectionInfo?.fixedEntries && !entries.some((e) => e.id === entry.id),
              )}
              title={entryLabel(entry.id, entry.title)}
            >
              {i18n && <TranslationStatus i18n={i18n} slug={splitLocale(entry.id, locales).slug} />}
            </EntryItem>
          ))}
          {stray.map((entry) => (
            <EntryItem key={entry.id} collection={collection} entry={entry} title={entry.id}>
              <Badge variant="destructive">{t(($) => $.i18n.noLanguage)}</Badge>
            </EntryItem>
          ))}
        </ItemGroup>
      )}

      <NewEntryDialog
        open={showNewDialog}
        collection={collection}
        existingIds={entries.map((entry) => entry.id)}
        basePath={subDir}
        locales={i18n?.locales}
        locale={activeLocale}
        onSubmit={handleCreate}
        onCancel={() => setShowNewDialog(false)}
      />
    </div>
  );
}

/** An entry of the listing, `children` showing beside it. */
function EntryItem({
  collection,
  entry,
  title,
  draft,
  children,
}: {
  collection: string;
  entry: Pick<EntryMeta, "id" | "format">;
  draft?: boolean;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div role="listitem">
      <Item
        variant="outline"
        render={
          <Link {...entryLink(collection, entry.id)} search={draft ? { new: entry.format } : {}} />
        }
      >
        <ItemMedia variant="icon" className="text-muted-foreground">
          <File />
        </ItemMedia>
        <ItemContent>
          <ItemTitle>
            {title}
            <span className="text-xs text-muted-foreground">{entry.id}</span>
          </ItemTitle>
        </ItemContent>
        <ItemActions>
          {children}
          <ChevronRight className="size-4 text-muted-foreground" />
        </ItemActions>
      </Item>
    </div>
  );
}
