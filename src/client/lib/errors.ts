/**
 * Failures as the admin catches them. Apart from `api.ts`, so the query client
 * can decide on retries without importing what the API client imports.
 */
import i18n from "i18next";
import { config } from "@/client/lib/config";
import { CmsError } from "@/shared/errors";

/** Who the editor turns to, as the site configures it. */
export const contactName = (): string => config.contact ?? i18n.t(($) => $.media.siteAdmin);

/**
 * No answer from the CMS itself: the network failed, or the host answered in its place,
 * such as for a worker it killed. Whether a write took effect is unknown then.
 */
export class PlatformError extends Error {
  /** The status the host answered, absent where nothing arrived. */
  readonly status?: number;
  /** Seconds after which the host says asking again may succeed. */
  readonly retryAfter?: number;

  constructor(
    status?: number,
    write = false,
    { retryAfter, ...options }: ErrorOptions & { retryAfter?: number } = {},
  ) {
    const message = [
      status === undefined
        ? i18n.t(($) => $.errors.unreachable)
        : i18n.t(($) => $.errors.platform, { status }),
      i18n.t(($) => $.errors.askContact, { contact: contactName() }),
      ...(write ? [i18n.t(($) => $.errors.maybeSaved)] : []),
    ];

    super(message.join(" "), options);
    this.name = "PlatformError";
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

/** How long a failure asks to wait before asking again in milliseconds, none for most. */
export const retryDelayOf = (error: unknown): number =>
  error instanceof CmsError || error instanceof PlatformError ? (error.retryAfter ?? 0) * 1000 : 0;

/** Whether asking again could succeed: a network, platform or upstream failure, never a refusal. */
export const isTransient = (error: unknown): boolean =>
  error instanceof PlatformError || (error instanceof CmsError && error.code === "upstream");
