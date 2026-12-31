import { lazyImport } from "@/integration/public-modules";

/** The optional parts of the CMS, each linked into a build only where the site enables it. */
export interface Features {
  assistant: boolean;
  webmcp: boolean;
}

/** What stands in for `name` in a build without it, so nothing of it is there to reach. */
const absent = (name: string) => `export const ${name} = null;`;

/** What the admin loads on demand. */
export const adminFeatures = ({ assistant, webmcp }: Features): string => `\
${assistant ? `export const loadAssistant = ${lazyImport("astronaut-cms/admin-assistant")};` : absent("loadAssistant")}
${webmcp ? `export const loadWebmcp = ${lazyImport("astronaut-cms/admin-webmcp")};` : absent("loadWebmcp")}`;

export const serverFeatures = ({ assistant }: Features): string => `\
${assistant ? `export { createRelay } from "astronaut-cms/server-assistant";` : absent("createRelay")}`;
