import { config } from "astro/zod";

// Zod probes for `eval` as its first schema is built, which the CSP reports.
// The config is global, so it also covers the site's own copy of Zod.
config({ jitless: true });
