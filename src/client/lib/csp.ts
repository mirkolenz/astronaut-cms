/**
 * The nonce the admin page's policy admits `<style>` elements by, which Base UI
 * and dnd-kit add at runtime. It sits on a meta element, as Vite expects it, and
 * only the `nonce` property can read it, since the browser hides the attribute.
 */
export const cspNonce =
  globalThis.document?.querySelector<HTMLMetaElement>('meta[property="csp-nonce"]')?.nonce ||
  undefined;
