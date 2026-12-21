import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClientProvider, useMutation } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { useRunMutation } from "@/client/hooks/use-run-mutation";
import { queryClient } from "@/client/lib/query-client";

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
  await new Promise((resolve) => setTimeout(resolve));
  save();
  save(true);
  await expect.poll(() => sent.length).toBe(3);
});
