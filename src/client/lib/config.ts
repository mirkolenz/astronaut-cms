/**
 * The admin's configuration, delivered at runtime by the session probe rather
 * than bundled, so it reaches the browser only once the server has recognised
 * the editor.
 *
 * The object is filled in place, so the usual `import config from` still reads
 * the live values. {@link setConfig} runs in `bootstrap.ts` before the admin
 * chunk is imported, which is what makes a read at module scope safe.
 */
import type { CmsClientConfig } from "@/integration/types";

const config = {} as CmsClientConfig;

export function setConfig(value: CmsClientConfig): void {
  Object.assign(config, value);
}

export default config;
