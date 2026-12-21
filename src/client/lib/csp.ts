/** The nonce the page's policy admits `<style>` elements by, read from the `nonce` property as the browser hides the attribute. */
export const cspNonce =
  globalThis.document?.querySelector<HTMLMetaElement>('meta[property="csp-nonce"]')?.nonce ||
  undefined;
