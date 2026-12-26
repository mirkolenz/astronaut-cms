import { envField } from "astro/config";
import type { ParsedCmsConfig } from "@/integration/config-schema";
import type { AiServerConfig } from "@/integration/types";
import { GITHUB_CLIENT_SECRET_ENV, GITLAB_CLIENT_SECRET_ENV } from "@/shared/auth";
import {
  S3_ACCESS_KEY_ID_ENV,
  S3_SECRET_ACCESS_KEY_ENV,
  S3_SESSION_TOKEN_ENV,
} from "@/shared/media";
import { gatewayEnv } from "@/ai/gateway";

type SecretField = ReturnType<typeof envField.string>;

/**
 * The secrets the injected routes read, declared through `astro:env` so the site
 * types them without declaring anything itself. Every one is optional: a host
 * that injects secrets only at runtime (Workers, Netlify, Vercel) has none at
 * build time, so a build with `validateSecrets` must not demand them, and the
 * server log names a missing one on the request that needs it.
 */
export function secretsSchema(
  { storage, media }: ParsedCmsConfig,
  ai: AiServerConfig | null,
): Record<string, SecretField> {
  const names: string[] = [];

  if (storage.type !== "local") {
    names.push(storage.type === "github" ? GITHUB_CLIENT_SECRET_ENV : GITLAB_CLIENT_SECRET_ENV);
  }

  if (media.s3) names.push(S3_ACCESS_KEY_ID_ENV, S3_SECRET_ACCESS_KEY_ENV, S3_SESSION_TOKEN_ENV);

  if (ai) names.push(...gatewayEnv(ai.gateway));

  return Object.fromEntries(
    names.map((name) => [
      name,
      envField.string({ context: "server", access: "secret", optional: true }),
    ]),
  );
}
