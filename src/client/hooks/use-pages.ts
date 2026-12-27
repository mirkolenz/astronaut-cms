import { useState } from "react";

/** Few enough thumbnails to stay clear of a Git host's limit per minute. */
const PAGE_SIZE = 48;

/** One page of `items` and what its `Pager` needs, back at the first whenever `view`, all that narrows the list, changes. */
export function usePages<T>(items: readonly T[], view: string) {
  const [shown, setShown] = useState({ view, page: 0 });
  const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  const page = shown.view === view ? Math.min(shown.page, pages - 1) : 0;

  // Kept as shown, so neither an earlier view nor a list that grows again brings an old page back.
  if (shown.view !== view || shown.page !== page) setShown({ view, page });

  return {
    items: items.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE),
    page,
    pages,
    onPage: (next: number) => setShown({ view, page: next }),
  };
}
