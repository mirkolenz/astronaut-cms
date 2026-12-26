import type { CmsClientConfig } from "@/integration/types";

/** The admin's configuration, a live binding that is set before anything reading it is imported. */
export let config: CmsClientConfig;

/** Bootstrap receives the configuration before importing the editor. */
export function setConfig(value: CmsClientConfig): void {
  config = value;
}
