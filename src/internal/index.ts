/**
 * Machine-only entry points, not part of the public API: reached only by
 * generated code and build-time aliasing.
 *
 * - `loader-stubs`: aliased in for `astro:content` and `astro/loaders` when the
 *   integration loads the content config in Node.
 * - `user-config`: the `cms.config.ts` normalizer, run in Node and in the admin,
 *   where the `astronaut-cms-admin` condition resolves the admin's build of it.
 * - `propsResolver` and `InferComponentProps`: what generated wrappers read.
 * - `http` and `auth`: what `admin.astro`, which can only import package entry
 *   points, shares with the injected routes and the admin.
 */
export * from "@/internal/loader-stubs";
export * from "@/internal/user-config";
export { propsResolver, type InferComponentProps } from "@/shared/component-props";
export { HARDENING_HEADERS } from "@/shared/http";
export { ADMIN_ROOT_ID, ADMIN_SIGNIN_ID } from "@/shared/auth";
