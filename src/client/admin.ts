/**
 * What a page that a site adds to the admin is built with, see `definePage` in
 * `astronaut-cms/config`. Its UI components are those of the admin, each its
 * own entry below `astronaut-cms/ui/`, such as `astronaut-cms/ui/button`.
 *
 * Everything here addresses the page that renders it, and none of it exposes
 * how the admin routes, caches or reaches the server.
 */
export type { PageProps } from "@/config";
export {
  PageLink,
  usePageMutation,
  usePageQuery,
  type PageMutation,
  type PageMutationOptions,
  type PageQueryOptions,
} from "@/client/lib/site-pages";
export { PageHeader } from "@/client/components/page-header";
export { ErrorBanner } from "@/client/components/error-banner";
export { toast } from "@/client/components/ui/toast";
