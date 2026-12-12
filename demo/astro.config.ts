import { defineConfig } from "astro/config";
import mdx from "@astrojs/mdx";
import react from "@astrojs/react";
import cms from "astronaut-cms";

// A deliberately minimal setup: the CMS auto-discovers the collections in
// `src/content.config.ts` and the block components in `src/cms.config.ts`, then
// serves a schema-driven admin panel at `/cms`. Local storage keeps the demo
// zero-config. Run `npm run dev` and open `/cms`, no OAuth required. Swap in
// a `{ type: "github", repo, clientId }` backend to publish edits as commits.
//
// There is no server adapter: the demo exists to be run locally, so it builds
// as a static site and the admin is reachable through `astro dev` alone.
export default defineConfig({
  site: "https://example.com",
  // Skips the posts whose `cacheKey` is unchanged since the last build.
  experimental: { incrementalBuild: true },
  integrations: [
    mdx(),
    react(),
    cms({
      storage: { type: "local" },
      // Agentic AI assistant, pointed at a local llama.cpp `llama-server`
      // (OpenAI-compatible at /v1). The browser runs the agent loop; only model
      // inference is proxied through the injected relay route. No API key is
      // needed for a local server; set ASTRONAUT_CMS_AI_API_KEY for a remote one.
      ai: {
        enabled: true,
        gateway: { type: "custom", baseUrl: "http://localhost:18000/v1" },
        models: [{ id: "qwen3.6-35b-a3b", reasoning: ["low", "medium", "high"] }],
      },
    }),
  ],
});
