/**
 * Machine-only entry points, not part of the public API: reached only by
 * generated code and build-time aliasing.
 *
 * - `loader-stubs`: aliased in for `astro:content` and `astro/loaders` when the
 *   integration loads the content config in Node.
 * - `propsResolver` and `InferComponentProps`: what generated wrappers read.
 * - `http` and `auth`: what `admin.astro`, which can only import package entry
 *   points, shares with the injected routes and the admin.
 */
export * from "@/internal/loader-stubs";
export { propsResolver, type InferComponentProps } from "@/shared/component-props";
export { HARDENING_HEADERS } from "@/shared/http";
export { ADMIN_ROOT_ID, ADMIN_SIGNIN_ID } from "@/shared/auth";
export { signInText } from "@/shared/sign-in";
