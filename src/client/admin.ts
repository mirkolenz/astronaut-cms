/**
 * What a page that a site adds to the admin is built with, see `definePage` in `astronaut-cms/config`.
 * Everything here addresses the page that renders it, and none of it exposes how the admin routes or caches.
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
export { collectionLabel } from "@/client/lib/collections";
export { PageHeader } from "@/client/components/page-header";
export { ErrorBanner } from "@/client/components/error-banner";
export { toast } from "@/client/components/ui/toast";
