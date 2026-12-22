/**
 * Failures as the admin catches them. Apart from `api.ts`, so the query client
 * can decide on retries without importing what the API client imports.
 */
import i18n from "i18next";
import config from "@/client/lib/config";
import type { ErrorCode, Failure } from "@/shared/errors";

/** Who the editor turns to, as the site configures it. */
export const contactName = (): string => config.contact ?? i18n.t(($) => $.media.siteAdmin);

/** A refusal from the CMS server, keeping the code the UI reacts to. */
export class CmsError extends Error {
  readonly code: ErrorCode;

  constructor({ code, message }: Failure) {
    super(message);
    this.name = "CmsError";
    this.code = code;
  }
}

/**
 * No answer from the CMS itself: the network failed, or the host answered in its place,
 * such as for a worker it killed. Whether a write took effect is unknown then.
 */
export class PlatformError extends Error {
  /** The status the host answered, absent where nothing arrived. */
  readonly status?: number;

  constructor(status?: number, write = false, options?: ErrorOptions) {
    const contact = contactName();
    const message =
      status === undefined
        ? i18n.t(($) => $.errors.unreachable, { contact })
        : i18n.t(($) => $.errors.platform, { status, contact });

    super(write ? `${message} ${i18n.t(($) => $.errors.maybeSaved)}` : message, options);
    this.name = "PlatformError";
    this.status = status;
  }
}

/** A step of a request to the CMS, whose network and parse failures are the platform's. */
export async function reached<T>(step: Promise<T>, status?: number, write = false): Promise<T> {
  try {
    return await step;
  } catch (error) {
    // `fetch` rejects with a TypeError, and `json` with a SyntaxError on an answer cut short or foreign.
    if (error instanceof TypeError || error instanceof SyntaxError) {
      throw new PlatformError(status, write, { cause: error });
    }

    throw error;
  }
}

/** Whether asking again could succeed: a network, platform or upstream failure, never a refusal. */
export const isTransient = (error: unknown): boolean =>
  error instanceof PlatformError || (error instanceof CmsError && error.code === "upstream");
