import { Fragment, useEffect } from "react";
import { Link, useMatches, useParams, useSearch } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { cn } from "cn";
import { collectionLabel, isSingleton } from "@/client/lib/collections";
import { basename } from "pathe";
import { toLabel } from "@/shared/labels";
import { dirSegments, parentDir } from "@/client/lib/entry-tree";
import { joinLocale, splitLocale } from "@/shared/i18n";
import { collectionI18n } from "@/client/lib/content-i18n";
import { Scale } from "lucide-react";
import { fileUrl } from "@/client/lib/routes";
import { libraryLabel } from "@/client/lib/media";
import { sitePages } from "@/client/lib/site-pages";
import { LICENSES_PATH } from "@/shared/auth";
import { UiLocaleMenu } from "@/client/components/layout/ui-locale-menu";
import { LabelTooltip } from "@/client/components/icon-button";
import { buttonVariants } from "@/client/components/ui/button";
import { SidebarTrigger } from "@/client/components/ui/sidebar";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/client/components/ui/breadcrumb";

interface BreadcrumbSegment {
  label: string;
  to?: string;
  params?: Record<string, string>;
  search?: Record<string, string>;
}

export function Header() {
  const { t } = useTranslation();
  const params = useParams({ strict: false });
  const search = useSearch({ strict: false });
  const { collection, library } = params;
  const routeId = useMatches({ select: (matches) => matches.at(-1)?.routeId });
  // A refused path names nothing, its params being as typed.
  const notFound = useMatches({
    select: (matches) => matches.some((match) => match.status === "notFound" || match._notFound),
  });

  const segments: BreadcrumbSegment[] = [{ label: t(($) => $.layout.breadcrumbRoot), to: "/" }];

  if (notFound) {
    segments.push({ label: t(($) => $.errors.notFound) });
  } else if (routeId === "/changes") {
    segments.push({ label: t(($) => $.changes.title) });
  } else if (routeId === "/assistant") {
    segments.push({ label: t(($) => $.ai.title) });
  } else if (params.page) {
    segments.push({ label: sitePages.get(params.page)?.label ?? params.page });
  } else if (library) {
    segments.push({ label: libraryLabel(library) });
  } else if (collection && isSingleton(collection)) {
    // A singleton's one entry is the collection, so there is no listing to link to.
    segments.push({ label: collectionLabel(collection) });
  } else if (collection) {
    // Folder trail: the entry's parent folders when editing an entry, otherwise
    // the directory currently being browsed on the collection index. Its leading
    // segment is the language, which the collection page shows as tabs rather
    // than a folder, so it is dropped here but kept in every link, otherwise
    // going up would silently land in the default language.
    const dir = params.entry ? parentDir(params.entry) : (search.dir ?? "");
    const { locale, slug } = splitLocale(dir, collectionI18n(collection)?.locales ?? []);
    const dirLink = (path: string) => ({
      to: "/collections/$collection",
      params: { collection },
      search: { dir: locale ? joinLocale(locale, path) : path },
    });

    segments.push({ label: collectionLabel(collection), ...dirLink("") });

    for (const folder of dirSegments(slug)) {
      segments.push({ label: folder.name, ...dirLink(folder.path) });
    }

    if (params.entry) {
      segments.push({ label: toLabel(basename(params.entry)) });
    }
  }

  // The trail, innermost first, names the tab as well.
  const title = [
    ...segments
      .slice(1)
      .map((segment) => segment.label)
      .reverse(),
    t(($) => $.layout.appName),
  ].join(" · ");

  useEffect(() => {
    document.title = title;
  }, [title]);

  return (
    <header className="@container flex h-14 short:h-11 shrink-0 items-center gap-2 border-b px-4 print:hidden">
      <LabelTooltip label={t(($) => $.layout.toggleSidebar)} shortcut={["mod", "B"]}>
        <SidebarTrigger aria-label={t(($) => $.layout.toggleSidebar)} />
      </LabelTooltip>
      <Breadcrumb className="min-w-0">
        <BreadcrumbList className="flex-nowrap">
          {segments.map((seg, i) => (
            <Fragment key={`${seg.to ?? ""}-${seg.search?.dir ?? ""}-${seg.label}`}>
              {i > 0 && (
                <BreadcrumbSeparator className={cn(i < segments.length - 1 && "@max-xl:hidden")} />
              )}
              <BreadcrumbItem
                // Where room is short, the way up is one level. The page is named
                // by its heading as well, so its name gives way first.
                className={cn(
                  i < segments.length - 1 ? "min-w-0" : "min-w-12 shrink-9999",
                  i < segments.length - 2 && "@max-xl:hidden",
                )}
              >
                {i < segments.length - 1 && seg.to ? (
                  <BreadcrumbLink
                    className="truncate pointer-coarse:py-3"
                    render={
                      <Link to={seg.to} params={seg.params ?? {}} search={seg.search ?? {}} />
                    }
                  >
                    {seg.label}
                  </BreadcrumbLink>
                ) : (
                  <BreadcrumbPage className="truncate">{seg.label}</BreadcrumbPage>
                )}
              </BreadcrumbItem>
            </Fragment>
          ))}
        </BreadcrumbList>
      </Breadcrumb>
      <div className="ml-auto flex items-center gap-1">
        <LabelTooltip label={t(($) => $.layout.licenses)}>
          <a
            href={fileUrl(LICENSES_PATH)}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={t(($) => $.layout.licenses)}
            className={buttonVariants({ variant: "ghost", size: "icon-sm" })}
          >
            <Scale />
          </a>
        </LabelTooltip>
        <UiLocaleMenu />
      </div>
    </header>
  );
}
