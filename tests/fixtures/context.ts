import type { RequestContext } from "@/server/context";

export type Storage = RequestContext["storage"];
export type Media = ReturnType<RequestContext["media"]>;

export const unreachable = () => {
  throw new Error("the backend should not have been reached");
};

/** A backend that answers the `methods` given and fails the test on any other call. */
export function backend<T extends object>(methods: Partial<T>): T {
  return new Proxy(methods, { get: (target, key) => Reflect.get(target, key) ?? unreachable }) as T;
}

/** A request context whose every backend is unreachable unless `overrides` provides it. */
export function context(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    session: { id: 1, token: "", login: "test", signedInAt: 0 },
    storage: backend<Storage>({}),
    media: () => backend<Media>({}),
    published: unreachable,
    drafts: unreachable,
    ...overrides,
  };
}
