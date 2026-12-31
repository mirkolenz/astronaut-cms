/**
 * Stateless tokens only this deployment can read, so a serverless one needs no store.
 * A JWE (`dir` + A256GCM) gives an `exp` the server enforces and an `aud` that names the kind of the token.
 */
import { hkdfSync } from "node:crypto";
import type { JWTPayload } from "jose";
import { EncryptJWT } from "jose/jwt/encrypt";
import { jwtDecrypt } from "jose/jwt/decrypt";
import type { z } from "astro/zod";

/** Who issued the token, so one verifier can refuse a well-formed foreign one. */
const ISSUER = "astronaut-cms";
const JWE_HEADER = { alg: "dir", enc: "A256GCM" };

type Audience = "session" | "oauth-login";

/** The secret behind the tokens of the kinds `A`, each kind having a key of its own, so none opens as another. */
export class SealingKey<A extends Audience> {
  readonly #secret: string;

  constructor(secret: string) {
    this.#secret = secret;
  }

  for(audience: A): Uint8Array {
    return new Uint8Array(hkdfSync("sha256", this.#secret, "", `astronaut-cms v3 ${audience}`, 32));
  }
}

/** One kind of token, named by its `audience` and carrying what `schema` describes. */
export function createSeal<A extends Audience, T extends JWTPayload>(
  audience: A,
  schema: z.ZodType<T>,
) {
  return {
    /** Seals the claims until `expiry`, in epoch milliseconds. */
    seal: (key: SealingKey<A>, claims: T, expiry: number): Promise<string> =>
      new EncryptJWT(claims)
        .setProtectedHeader(JWE_HEADER)
        .setIssuer(ISSUER)
        .setAudience(audience)
        .setIssuedAt()
        .setExpirationTime(Math.floor(expiry / 1000))
        .encrypt(key.for(audience)),

    /** The claims, null for a token that is foreign, altered, expired or of another kind. */
    open: async (key: SealingKey<A>, token: string): Promise<T | null> => {
      try {
        const { payload } = await jwtDecrypt(token, key.for(audience), {
          keyManagementAlgorithms: [JWE_HEADER.alg],
          contentEncryptionAlgorithms: [JWE_HEADER.enc],
          issuer: ISSUER,
          audience,
          requiredClaims: ["exp"],
        });

        return schema.parse(payload);
      } catch {
        return null;
      }
    },
  };
}
