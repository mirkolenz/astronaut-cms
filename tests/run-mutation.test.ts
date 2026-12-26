import "@tests/fixtures/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClientProvider, useMutation } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { useRunMutation } from "@/client/hooks/use-run-mutation";
import { CmsError } from "@/shared/errors";
import { queryClient } from "@/client/lib/query-client";
import { settle } from "@tests/fixtures/settle";

it("drops a second save until the first settled, unless it may run along with it", async () => {
  const sent: PromiseWithResolvers<void>[] = [];
  let save = (_concurrent?: boolean) => {};

  // Rendered once, which is all the hooks need to run a write.
  function Page() {
    const run = useRunMutation();
    const mutation = useMutation({
      mutationFn: () => {
        const request = Promise.withResolvers<void>();

        sent.push(request);

        return request.promise;
      },
    });

    save = (concurrent) => run(mutation, undefined, { concurrent });

    return null;
  }

  renderToStaticMarkup(
    createElement(QueryClientProvider, { client: queryClient }, createElement(Page)),
  );

  save();
  save();
  await expect.poll(() => sent.length).toBe(1);

  sent[0]?.reject(new Error("Refused."));
  await settle();
  save();
  save(true);
  await expect.poll(() => sent.length).toBe(3);
});

it("settles an awaited write once it failed, with the cache aged for a stale one", async () => {
  const aged = vi.spyOn(queryClient, "invalidateQueries");
  let reorder = (): Promise<void> => Promise.resolve();

  function Page() {
    const run = useRunMutation();
    const mutation = useMutation({
      mutationFn: () => Promise.reject(new CmsError({ code: "staleChangeset", message: "Stale." })),
    });

    reorder = () => run(mutation, undefined);

    return null;
  }

  renderToStaticMarkup(
    createElement(QueryClientProvider, { client: queryClient }, createElement(Page)),
  );

  await reorder();
  expect(aged).toHaveBeenCalled();
});
