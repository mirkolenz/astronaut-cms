import type { ReactNode } from "react";
import { Link, useMatchRoute, useParams } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { GitCompareArrows, Image, Cloud, Bot, ExternalLink, PanelsTopLeft } from "lucide-react";
import { sidebar } from "virtual:astronaut-cms/user-config";
import type { ComponentIcon } from "@/config";
import config from "@/client/lib/config";
import { libraryLabel } from "@/client/lib/media";
import { mediaLibraries, type MediaLibraryId } from "@/shared/media";
import { useChanges } from "@/client/queries/use-entries";
import { collectionIcon, collectionLabel } from "@/client/lib/collections";
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/client/components/ui/sidebar";
// `?url` keeps this a URL string, as a bare image import resolves to Astro's ImageMetadata.
import logoUrl from "@/brand/logo-64.webp?url";

const LIBRARY_ICONS = { repo: Image, s3: Cloud } satisfies Record<MediaLibraryId, ComponentIcon>;

interface NavItemProps {
  to: string;
  params?: Record<string, string>;
  icon: ComponentIcon;
  label: string;
  badge?: ReactNode;
  /** Takes the place of matching the route, for params that URLs spell differently. */
  active?: boolean;
}

/** A link of the sidebar, active anywhere below its route. */
function NavItem({ to, params, icon: Icon, label, badge, active }: NavItemProps) {
  const { setOpenMobile } = useSidebar();
  const matchRoute = useMatchRoute();

  return (
    <SidebarMenuItem>
      {/* The mobile sheet would otherwise stay open over the page just navigated to. */}
      <SidebarMenuButton
        render={<Link to={to} params={params ?? {}} />}
        isActive={active ?? !!matchRoute({ to, params, fuzzy: true })}
        onClick={() => setOpenMobile(false)}
      >
        <Icon />
        <span>{label}</span>
      </SidebarMenuButton>
      {badge}
    </SidebarMenuItem>
  );
}

export function AppSidebar() {
  const { t } = useTranslation();
  const { open, setOpenMobile } = useSidebar();
  const pending = useChanges().data?.changes.length ?? 0;
  const { collection } = useParams({ strict: false });

  return (
    // Out of sight, its links are out of reach too, which the sheet on mobile sees to itself.
    <Sidebar variant="inset" inert={!open}>
      {/* The landmark, without a box of its own. */}
      <nav aria-label={t(($) => $.layout.appName)} className="contents">
        <SidebarHeader>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                render={<Link to="/" />}
                size="lg"
                className="text-base font-semibold"
                onClick={() => setOpenMobile(false)}
              >
                <img src={logoUrl} alt="" className="size-8" />
                <span>{t(($) => $.layout.appName)}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarHeader>
        <SidebarContent>
          <SidebarGroup>
            <SidebarGroupLabel>{t(($) => $.layout.collections)}</SidebarGroupLabel>
            <SidebarMenu>
              {Object.keys(config.collections).map((name) => (
                <NavItem
                  key={name}
                  to="/collections/$collection"
                  params={{ collection: name }}
                  icon={collectionIcon(name)}
                  label={collectionLabel(name)}
                  active={collection === name}
                />
              ))}
            </SidebarMenu>
          </SidebarGroup>
          <SidebarGroup>
            <SidebarGroupLabel>{t(($) => $.layout.workspace)}</SidebarGroupLabel>
            <SidebarMenu>
              {mediaLibraries(config.media).map((library) => (
                <NavItem
                  key={library}
                  to="/media/$library"
                  params={{ library }}
                  icon={LIBRARY_ICONS[library]}
                  label={libraryLabel(library)}
                />
              ))}
              <NavItem
                to="/changes"
                icon={GitCompareArrows}
                label={t(($) => $.changes.title)}
                badge={
                  pending > 0 && (
                    <SidebarMenuBadge className="pointer-coarse:top-2.5!">
                      {pending}
                    </SidebarMenuBadge>
                  )
                }
              />
              {config.ai && <NavItem to="/assistant" icon={Bot} label={t(($) => $.ai.title)} />}
            </SidebarMenu>
          </SidebarGroup>
          {sidebar.length > 0 && (
            <SidebarGroup>
              <SidebarGroupLabel>{t(($) => $.layout.site)}</SidebarGroupLabel>
              <SidebarMenu>
                {sidebar.map((item) =>
                  item.kind === "page" ? (
                    <NavItem
                      key={item.key}
                      to="/pages/$page/$"
                      params={{ page: item.key }}
                      icon={item.icon ?? PanelsTopLeft}
                      label={item.label}
                    />
                  ) : (
                    // A plain anchor, it leaves the admin, whose unsaved edits the browser guards.
                    <SidebarMenuItem key={item.key}>
                      <SidebarMenuButton render={<a href={item.href} />}>
                        {item.icon ? <item.icon /> : <ExternalLink />}
                        <span>{item.label}</span>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  ),
                )}
              </SidebarMenu>
            </SidebarGroup>
          )}
        </SidebarContent>
      </nav>
    </Sidebar>
  );
}
