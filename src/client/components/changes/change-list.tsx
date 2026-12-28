import { useState } from "react";
import { Check } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Skeleton } from "@/client/components/ui/skeleton";
import { formatSize } from "@/client/lib/media";
import { queryClient } from "@/client/lib/query-client";
import { cmsKeys } from "@/client/lib/query-keys";
import { toLabel } from "@/shared/labels";
import type { ChangeDetail, FileChange, ReviewFile } from "@/shared/types";
import { describeChange } from "@/client/lib/changes";
import { diffWords } from "@/client/lib/diff";
import { Segments, TextDiff } from "@/client/components/changes/text-diff";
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
import { comparisonQuery, useDeployment, useReviewed } from "@/client/queries/use-entries";
import { errorCode } from "@/shared/errors";

const SIDES = ["before", "after"] as const;

type Side = (typeof SIDES)[number];

/** Which version of a file this is, its size and where to open it. */
function VersionHeader({ side, file }: { side: Side; file?: ReviewFile }) {
  const { t } = useTranslation();
  const label = t(($) => $.changes[side]);

  return (
    <div className="flex flex-wrap items-baseline gap-x-2 text-xs">
      <span className="font-medium">{label}</span>
      {file?.size !== undefined && (
        <span className="text-muted-foreground">{formatSize(file.size)}</span>
      )}
      {file?.url && (
        <ExternalLink className="underline" href={file.url}>
          {t(($) => $.changes.openFile, { version: label })}
        </ExternalLink>
      )}
    </div>
  );
}

/** Short values and files without text are shown side by side. */
function Versions(detail: ChangeDetail) {
  const { t } = useTranslation();
  const words = diffWords(detail.before?.text ?? "", detail.after?.text ?? "");

  return (
    <div className="grid gap-2 md:grid-cols-2">
      {SIDES.map((side) => {
        const file = detail[side];
        const { image, text, url } = file ?? {};

        return (
          <div key={side} className="min-w-0 space-y-1 rounded-lg bg-muted/50 p-3">
            <VersionHeader side={side} file={file} />
            {image && (
              <img
                className="max-h-48 object-contain"
                src={image}
                alt={t(($) => $.changes[side])}
              />
            )}
            {text !== undefined ? (
              <div className="max-h-96 overflow-auto text-sm whitespace-pre-wrap wrap-anywhere">
                <Segments segments={words[side]} removed={side === "before"} />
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

/** Long or multi-line texts read better as a diff than side by side. */
const isLong = (text = "") => text.length > 200 || text.includes("\n");

function ComparisonDetails({
  change: { path, previousPath },
  digest,
}: {
  change: FileChange;
  digest: string;
}) {
  const { t } = useTranslation();
  const { data, error, refetch } = useQuery(comparisonQuery(digest, path));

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

  if (!data)
    return <Skeleton role="status" aria-label={t(($) => $.editors.loading)} className="h-24" />;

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
      {SIDES.every((side) => !data[side] || data[side].text !== undefined) ? (
        <>
          <div className="flex flex-wrap gap-x-4">
            {SIDES.map(
              (side) => data[side] && <VersionHeader key={side} side={side} file={data[side]} />,
            )}
          </div>
          <TextDiff
            before={data.before?.text ?? ""}
            after={data.after?.text ?? ""}
            className="font-mono text-xs"
          />
        </>
      ) : (
        <Versions before={data.before} after={data.after} />
      )}
    </div>
  );

  const FieldHeading = data.title ? "h3" : "h2";

  return (
    <div className="space-y-4">
      {data.title && <h2 className="text-lg font-semibold wrap-anywhere">{data.title}</h2>}
      {data.fields.map(({ record, order, label, field, ...values }, index) => {
        const before = version(values.before);
        const after = version(values.after);

        return (
          <section key={index} className="space-y-1">
            <FieldHeading className="font-medium wrap-anywhere">
              {record && `${toLabel(record)} / `}
              {order
                ? t(($) => $.changes.order)
                : (label ?? (field ? toLabel(field) : t(($) => $.changes.content)))}
            </FieldHeading>
            {isLong(before?.text) || isLong(after?.text) ? (
              <TextDiff before={before?.text ?? ""} after={after?.text ?? ""} />
            ) : (
              <Versions before={before} after={after} />
            )}
          </section>
        );
      })}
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
  reviewed,
  first,
}: {
  change: FileChange;
  changes: FileChange[];
  digest: string;
  preview?: string;
  reviewed: boolean;
  first: boolean;
}) {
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
          {reviewed && (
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
  const reviewed = useReviewed(changes, digest);

  if (!changes.length) return <p>{t(($) => $.changes.none)}</p>;

  // The first change still to review starts open.
  const first = reviewed.indexOf(false);

  return (
    <ItemGroup>
      {changes.map((change, index) => (
        <ChangeRow
          key={digest + change.path}
          first={index === first}
          reviewed={!!reviewed[index]}
          change={change}
          changes={changes}
          digest={digest}
          preview={phase === "success" ? url : undefined}
        />
      ))}
    </ItemGroup>
  );
}
