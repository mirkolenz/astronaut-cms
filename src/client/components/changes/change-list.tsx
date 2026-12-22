import { useState } from "react";
import { Check } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { formatSize } from "@/client/lib/media";
import { queryClient } from "@/client/lib/query-client";
import { cmsKeys } from "@/client/lib/query-keys";
import { call } from "@/client/lib/api";
import { toLabel } from "@/shared/labels";
import type { ChangeDetail, FileChange } from "@/shared/types";
import { describeChange } from "@/client/lib/changes";
import { ItemGroup, ItemTitle } from "@/client/components/ui/item";
import { CollapsibleItem } from "@/client/components/collapsible-item";
import { DisclosureChevron } from "@/client/components/disclosure-chevron";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/client/components/ui/collapsible";
import { Badge } from "@/client/components/ui/badge";
import { Button } from "@/client/components/ui/button";
import { ExternalLink } from "@/client/components/external-link";
import { EntryLink, EntryPreviewLink } from "@/client/components/changes/entry-link";
import { DiscardChange } from "@/client/components/changes/discard-change";
import { useDeployment } from "@/client/queries/use-entries";
import { errorCode } from "@/shared/errors";

interface Comparison {
  change: FileChange;
  digest: string;
}

const words = new Intl.Segmenter(undefined, { granularity: "word" });

/** Find the common context once for both sides. */
function changedSpan(before: string, after: string) {
  const span = { start: 0, beforeEnd: before.length, afterEnd: after.length };

  if (before && after && before.length < 20_000 && after.length < 20_000) {
    const a = Array.from(words.segment(before), ({ segment }) => segment);
    const b = Array.from(words.segment(after), ({ segment }) => segment);
    const count = Math.min(a.length, b.length);
    let prefix = 0;
    let suffix = 0;

    while (prefix < count && a[prefix] === b[prefix]) prefix++;

    while (suffix < count - prefix && a.at(-1 - suffix) === b.at(-1 - suffix)) suffix++;

    span.start = a.slice(0, prefix).join("").length;
    span.beforeEnd -= a.slice(a.length - suffix).join("").length;
    span.afterEnd -= b.slice(b.length - suffix).join("").length;
  }

  return span;
}

/** Field summaries and original files use the same before-and-draft layout. */
function Versions({ before, after, exact = false }: ChangeDetail & { exact?: boolean }) {
  const { t } = useTranslation();
  const a = before?.text ?? "";
  const b = after?.text ?? "";
  const span = !exact && a !== b ? changedSpan(a, b) : null;

  return (
    <div className="grid gap-2 md:grid-cols-2">
      {(["before", "after"] as const).map((side) => {
        const original = side === "before";
        const file = original ? before : after;
        const { image, text, url, size } = file ?? {};
        const label = t(($) => $.changes[side]);
        const end = original ? span?.beforeEnd : span?.afterEnd;
        const Mark = original ? "del" : "ins";

        return (
          <div key={side} className="min-w-0 space-y-1 rounded-lg bg-muted/50 p-3">
            <div className="flex flex-wrap items-baseline gap-x-2 text-xs">
              <span className="font-medium">{label}</span>
              {size !== undefined && (
                <span className="text-muted-foreground">{formatSize(size)}</span>
              )}
              {url && (
                <ExternalLink className="underline" href={url}>
                  {t(($) => $.changes.openFile, { version: label })}
                </ExternalLink>
              )}
            </div>
            {image && <img className="max-h-48 object-contain" src={image} alt={label} />}
            {text !== undefined ? (
              <div
                className={`max-h-96 overflow-auto whitespace-pre-wrap wrap-anywhere ${exact ? "font-mono text-xs" : "text-sm"}`}
              >
                {span && end !== undefined ? (
                  <>
                    {text.slice(0, span.start)}
                    <Mark className={original ? "bg-red-500/15" : "bg-green-500/15"}>
                      {text.slice(span.start, end)}
                    </Mark>
                    {text.slice(end)}
                  </>
                ) : (
                  text
                )}
              </div>
            ) : (
              !image &&
              !url && (
                <p className="text-sm text-muted-foreground">
                  {t(($) => (file ? $.changes.unavailableFile : $.changes.blank))}
                </p>
              )
            )}
          </div>
        );
      })}
    </div>
  );
}

function ComparisonDetails({ change: { path, previousPath }, digest }: Comparison) {
  const { t } = useTranslation();
  const { data, error, refetch } = useQuery({
    queryKey: [...cmsKeys.comparisons(digest), path],
    queryFn: () => call("getChangeDetail", { path, digest }),
    staleTime: Infinity,
    // The review gate counts these results, so they outlive the row that is closed.
    gcTime: Infinity,
  });

  if (error) {
    const stale = errorCode(error) === "staleChangeset";

    return (
      <p role="alert">
        {stale ? t(($) => $.publish.stale) : t(($) => $.changes.failedLoad)}
        <Button
          size="sm"
          variant="link"
          onClick={() =>
            void (stale ? queryClient.invalidateQueries({ queryKey: cmsKeys.changes }) : refetch())
          }
        >
          {t(($) => $.common.retry)}
        </Button>
      </p>
    );
  }

  if (!data) return <p role="status">{t(($) => $.editors.loading)}</p>;

  const version = (value: string | boolean | undefined) => {
    if (value === undefined) return undefined;

    if (typeof value === "string") return { text: value };

    return { text: t(($) => (value ? $.changes.yes : $.changes.no)) };
  };

  const source = (
    <div className="space-y-2">
      <div className="text-xs wrap-anywhere">
        {previousPath && <p>{t(($) => $.changes.previous, { name: previousPath })}</p>}
        <code>{path}</code>
      </div>
      <Versions before={data.before} after={data.after} exact={data.fields.length > 0} />
    </div>
  );

  return (
    <div className="space-y-4">
      {data.title && <h2 className="text-lg font-semibold wrap-anywhere">{data.title}</h2>}
      {data.fields.map(({ record, order, label, field, before, after }, index) => (
        <section key={index} className="space-y-1">
          <h3 className="font-medium wrap-anywhere">
            {record && `${toLabel(record)} / `}
            {order
              ? t(($) => $.changes.order)
              : (label ?? (field ? toLabel(field) : t(($) => $.changes.content)))}
          </h3>
          <Versions before={version(before)} after={version(after)} />
        </section>
      ))}
      {data.fields.length > 0 ? (
        <Collapsible>
          <CollapsibleTrigger className="group/disclosure flex items-center gap-1 font-medium">
            <DisclosureChevron className="size-4" />
            {t(($) => $.changes.exact)}
          </CollapsibleTrigger>
          <CollapsibleContent className="mt-2">{source}</CollapsibleContent>
        </Collapsible>
      ) : (
        source
      )}
    </div>
  );
}

function ChangeRow({
  change,
  changes,
  digest,
  preview,
  first,
}: Comparison & { changes: FileChange[]; preview?: string; first: boolean }) {
  const { t } = useTranslation();
  const { label, collection, entryId, kind } = describeChange(change);
  const [open, setOpen] = useState(first);

  return (
    <CollapsibleItem
      open={open}
      onOpenChange={setOpen}
      role="listitem"
      actions={<DiscardChange change={change} changes={changes} digest={digest} name={label} />}
      label={
        <ItemTitle className="flex-wrap wrap-anywhere">
          {label}
          <Badge variant={kind === "deleted" ? "destructive" : "secondary"}>
            {t(($) => $.changes[kind])}
          </Badge>
          {change.preReviewed && (
            <Badge variant="outline">
              <Check />
              {t(($) => $.changes.reviewed)}
            </Badge>
          )}
        </ItemTitle>
      }
    >
      {collection && entryId && kind !== "deleted" && (
        <div className="mb-2 flex flex-wrap">
          <EntryLink collection={collection} entryId={entryId} />
          {preview && <EntryPreviewLink base={preview} collection={collection} entryId={entryId} />}
        </div>
      )}
      {open && <ComparisonDetails change={change} digest={digest} />}
    </CollapsibleItem>
  );
}

export function ChangeList({ changes, digest }: { changes: FileChange[]; digest: string }) {
  const { t } = useTranslation();
  const { url, phase } = useDeployment("preview");

  if (!changes.length) return <p>{t(($) => $.changes.empty)}</p>;

  // The first change still to review starts open.
  const first = changes.find((change) => !change.preReviewed);

  return (
    <ItemGroup>
      {changes.map((change) => (
        <ChangeRow
          key={digest + change.path}
          first={change === first}
          change={change}
          changes={changes}
          digest={digest}
          preview={phase === "success" ? url : undefined}
        />
      ))}
    </ItemGroup>
  );
}
