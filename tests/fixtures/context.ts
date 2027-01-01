import { client } from "virtual:astronaut-cms/server";
import type { RequestContext } from "@/server/context";
import { dispatch, type CmsCall } from "@/server/operations";
import { StorageBase } from "@/server/storage/base";
import type { ScanContext } from "@/shared/reference-scan";

export type Storage = RequestContext["storage"];
export type Media = ReturnType<RequestContext["media"]>;

const unreachable = () => {
  throw new Error("the backend should not have been reached");
};

/** What a backend has of its own. Not a thenable, so it can be awaited like the real ones. */
const INHERITED = new Set<string | symbol>(["buildOn", "then"] satisfies (
  | keyof Storage
  | "then"
)[]);

/** A backend that answers the `methods` given and fails the test on any other call. */
export function backend<T extends object>(methods: Partial<T>): T {
  return new Proxy(methods, {
    get: (target, key) =>
      Reflect.get(target, key) ??
      (INHERITED.has(key) ? Reflect.get(StorageBase.prototype, key) : unreachable),
  }) as T;
}

/** A call that runs each operation against `ctx`, as the server does. */
export const calling =
  (ctx: RequestContext): CmsCall =>
  (name, input) =>
    dispatch(ctx, name, input);

/** The admin's side of a reference scan, over `call`. */
export const scanContext = (call: CmsCall): ScanContext => ({
  call,
  config: client,
});

/** A request context whose every backend is unreachable unless `overrides` provides it. */
export function context(overrides: Partial<RequestContext> = {}): RequestContext {
  const storage = overrides.storage ?? backend<Storage>({});

  return {
    session: { id: 1, token: "", login: "test", signedInAt: 0 },
    byAgent: false,
    storage,
    media: () => backend<Media>({}),
    at: () => storage,
    ...overrides,
  };
}
