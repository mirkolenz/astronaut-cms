/**
 * The pages a site adds to the admin through the `sidebar` export of `cms.config`,
 * and what their components are built with: the hooks and the link that
 * `astronaut-cms/admin` exports. Each addresses the page that renders it, so a
 * page never names its own key, the admin's routes or the CMS API.
 */
import { createContext, lazy, use, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useSuspenseQuery } from "@tanstack/react-query";
import type { z } from "astro/zod";
import { sidebar } from "virtual:astronaut-cms/user-config";
import { API_PAGES } from "@/shared/auth";
import { joinUrl } from "@/shared/url";
import { unwrap } from "@/client/lib/api";
import { queryClient } from "@/client/lib/query-client";
import { apiFetch, apiUrl } from "@/client/lib/routes";

/** The pages of `sidebar` by key, each loaded on first use. */
export const sitePages = new Map(
  sidebar.flatMap((item) =>
    item.kind === "page" ? [[item.key, { label: item.label, Page: lazy(item.load) }] as const] : [],
  ),
);

/** The key of the page that renders, which its hooks and links address. */
export const PageKeyContext = createContext<string | null>(null);

function usePageKey(): string {
  const key = use(PageKeyContext);

  if (key == null)
    throw new Error("astronaut-cms/admin is only usable within a page of the admin.");

  return key;
}

/** Kept apart from the CMS's own keys, which a write of the CMS ages. */
const queryKey = (key: string, segments: readonly string[] = []) => ["site-page", key, ...segments];

/** The page handler's URL for a path below it. */
const handlerUrl = (key: string, segments: readonly string[]) =>
  apiUrl(joinUrl(API_PAGES, key, ...segments.map(encodeURIComponent)));

/** What a page asks its handler for. */
export interface PageQueryOptions<T> {
  /** The path below the page's handler, such as `["orders", "42"]`. */
  segments?: readonly string[];
  /** Validates the answer and converts it, such as `z.coerce.date()` for a date sent as a string. */
  output: z.ZodType<T>;
}

/**
 * The answer to a `GET` of the page's handler. The page suspends until it
 * arrives, and a failure, which a handler answers with `pageError`,
 * shows in place of the page.
 */
export function usePageQuery<T>({ segments = [], output }: PageQueryOptions<T>): T {
  const key = usePageKey();

  return useSuspenseQuery({
    queryKey: queryKey(key, segments),
    queryFn: async ({ signal }) =>
      output.parse(await unwrap(await apiFetch(handlerUrl(key, segments), { signal }))),
  }).data;
}

/** What a page sends its handler. */
export interface PageMutationOptions<I, O> {
  /** The path below the page's handler, such as `["orders", "42", "cancel"]`. */
  segments?: readonly string[];
  /** Validates the body before it is sent, which the handler can validate with too. */
  input: z.ZodType<I>;
  /** Validates the answer and converts it. */
  output: z.ZodType<O>;
}

/** A page's mutation. */
export interface PageMutation<I, O> {
  /** Sends a body, resolving with the answer or rejecting with why it failed. */
  send: (body: I) => Promise<O>;
  /** Whether a send is in flight. */
  isPending: boolean;
}

/**
 * Sends a `POST` of a JSON body to the page's handler. Once it succeeds, every
 * query of the page is fetched again.
 */
export function usePageMutation<I, O>({
  segments = [],
  input,
  output,
}: PageMutationOptions<I, O>): PageMutation<I, O> {
  const key = usePageKey();
  const { mutateAsync, isPending } = useMutation({
    mutationFn: async (body: I) => {
      const response = await apiFetch(handlerUrl(key, segments), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input.parse(body)),
      });

      return output.parse(await unwrap(response));
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKey(key) }),
  });

  return { send: mutateAsync, isPending };
}

interface PageLinkProps {
  /** The path below the page, such as `["orders", "42"]`, its start when empty. */
  to: readonly string[];
  className?: string;
  children?: ReactNode;
}

/** A link to a path of the page that renders it. */
export function PageLink({ to, className, children }: PageLinkProps) {
  const page = usePageKey();

  return (
    <Link to="/pages/$page/$" params={{ page, _splat: to.join("/") }} className={className}>
      {children}
    </Link>
  );
}
