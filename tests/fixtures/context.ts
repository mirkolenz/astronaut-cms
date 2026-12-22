import { client, components } from "virtual:astronaut-cms/server";
import type { RequestContext } from "@/server/context";
import { dispatch, type CmsCall, type OperationOutput } from "@/server/operations";
import type { ScanContext } from "@/shared/reference-scan";

export type Storage = RequestContext["storage"];
export type Media = ReturnType<RequestContext["media"]>;

export const unreachable = () => {
  throw new Error("the backend should not have been reached");
};

/** A backend that answers the `methods` given and fails the test on any other call. */
export function backend<T extends object>(methods: Partial<T>): T {
  return new Proxy(methods, {
    // Not a thenable, so a backend can be awaited like the real ones.
    get: (target, key) => Reflect.get(target, key) ?? (key === "then" ? undefined : unreachable),
  }) as T;
}

/** A call that runs each operation against `ctx`, as the server does. */
export const calling =
  (ctx: RequestContext): CmsCall =>
  async (name, input) =>
    (await dispatch(ctx, name, input)) as OperationOutput<typeof name>;

/** The admin's side of a reference scan, over `call`. */
export const scanContext = (call: CmsCall): ScanContext => ({
  call,
  config: { ...client, components },
});

/** A request context whose every backend is unreachable unless `overrides` provides it. */
export function context(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    session: { id: 1, token: "", login: "test", signedInAt: 0 },
    storage: backend<Storage>({}),
    media: () => backend<Media>({}),
    published: unreachable,
    draft: unreachable,
    drafts: unreachable,
    ...overrides,
  };
}
