/**
 * The CMS server, as the admin sees it: one typed call per operation, typed by the
 * operation registry itself so the two cannot drift.
 *
 * Calls made in the same tick travel together, as the server runs a batch against a single context,
 * which saves cold starts and repository reads, but for {@link SENT_ALONE} and the assistant's.
 */
import type { QueryKey } from "@tanstack/react-query";
import { z } from "astro/zod";
import i18n from "i18next";
import type { OperationInput, OperationName, OperationOutput } from "@/server/operations";
import { ANSWER_HEADER, API_LOGOUT, API_RPC, MAX_BATCH_OPS } from "@/shared/auth";
import { ContentValidationError } from "@/shared/diagnostics";
import { failureBodySchema, readFailure } from "@/client/lib/failure";
import { CmsError, type Failure } from "@/shared/errors";
import { ASSISTANT_HEADER, WRITE_HEADER } from "@/shared/http";
import { isWriteOperation } from "@/shared/operations";
import { limiter, retrying } from "@/shared/parallel";
import { contactName, PlatformError, retryDelayOf } from "@/client/lib/errors";
import { invalidate, keysFor } from "@/client/lib/query-keys";
import { announceSignedOut, waitForSignIn } from "@/client/lib/reauth";
import { apiFetch, apiUrl } from "@/client/lib/routes";
import { checkVersion } from "@/client/lib/version";

/** The answer to a request made for its effect. */
export const ok = z.object({ ok: z.literal(true) });

/** The envelope of a batch. The data itself is typed by the operation registry the server ships with. */
const batchResponse = z.array(
  z.discriminatedUnion("ok", [
    ok.extend({ data: z.unknown() }),
    failureBodySchema.extend({ ok: z.literal(false) }),
  ]),
);

/** A refusal as the error the caller catches, the same for a whole request and for one operation of a batch. */
function toError(failure: Failure): Error {
  // A refusal the content caused keeps its findings, so the caller learns what to fix.
  if (failure.validation?.length) return new ContentValidationError(failure.validation);

  // The provider's own words name its API rather than what the editor can do.
  if (failure.code === "rateLimited" && failure.retryAfter !== undefined) {
    const count = Math.max(Math.ceil(failure.retryAfter / 60), 1);

    return new CmsError({ ...failure, message: i18n.t(($) => $.errors.rateLimited, { count }) });
  }

  if (failure.code !== "internal") return new CmsError(failure);

  const contact = i18n.t(($) => $.errors.askContact, { contact: contactName() });

  return new CmsError({ ...failure, message: `${failure.message} ${contact}` });
}

/**
 * A request to the CMS, answering with the JSON it sent. A refusal is thrown as it reads, and where no
 * answer of the CMS arrived a {@link PlatformError}, which says that a `write` may have landed all the same.
 * A `bare` one goes past `apiFetch` and takes nothing but the CMS's own answer.
 */
export async function cmsFetch<T>(
  schema: z.ZodType<T>,
  url: string,
  init?: RequestInit,
  { write = false, bare = false }: { write?: boolean; bare?: boolean } = {},
): Promise<T> {
  let response: Response | undefined;

  try {
    response = await (bare ? fetch : apiFetch)(url, init);
    checkVersion(response);

    // `apiFetch` catches what a proxy answers in place of the CMS, a bare request has to itself.
    if (response.ok && (!bare || response.headers.has(ANSWER_HEADER))) {
      const result = schema.safeParse(await response.json());

      if (!result.success) throw new PlatformError(response.status, write, { cause: result.error });

      return result.data;
    }
  } catch (error) {
    // `fetch` rejects with a TypeError, and `json` with a SyntaxError on an answer cut short or foreign.
    if (!(error instanceof TypeError || error instanceof SyntaxError)) throw error;

    throw new PlatformError(response?.status, write, { cause: error });
  }

  const { status, headers } = response;

  // Every CMS answer carries the header. A host refusing a body's size is told apart by its status.
  if (!headers.has(ANSWER_HEADER) && status !== 413) {
    const retryAfter = Number(headers.get("retry-after")) || undefined;

    throw new PlatformError(status, write, { retryAfter });
  }

  const failure = (await readFailure(response)) ?? {
    code: status === 413 ? "tooLarge" : "upstream",
    message: `Request failed (${status})`,
  };

  throw toError(failure);
}

/** One call waiting for the batch it will travel in. */
interface Queued {
  op: OperationName;
  input: unknown;
  /** Whether the assistant's tools made the call, which publishing asks to review. */
  assistant: boolean;
  /** What the operation ages once it succeeded. */
  keys: QueryKey[];
  resolve: (data: unknown) => void;
  reject: (error: unknown) => void;
}

const queue: Queued[] = [];

/** Operations reading a batch of files from the provider, each a request of its own, or they would share its subrequest limit. */
const SENT_ALONE: ReadonlySet<OperationName> = new Set([
  "getEntryFields",
  "scanReferences",
  "trashUnusedMedia",
]);

/** How many of those are on their way at once at most, which keeps a provider's rate limit in reach. */
const alone = limiter(4);

/** A macrotask rather than a microtask, as a microtask would close the batch between a render and its effects. */
function schedule(): void {
  if (queue.length === 1) setTimeout(flush);
}

function flush(): void {
  // What did not fit stays queued and needs a tick of its own, as `schedule` only fires on an empty queue.
  const batch = queue.splice(0, MAX_BATCH_OPS);

  if (queue.length) setTimeout(flush);

  void send(batch);
}

async function send(batch: Queued[]): Promise<void> {
  const write = batch.some(({ op }) => isWriteOperation(op));

  try {
    // A failure of the request itself, such as the whole batch being refused,
    // belongs to every call in it.
    const results = await cmsFetch(
      batchResponse,
      apiUrl(API_RPC),
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          // `astro dev` reads this to keep a save from reloading the page.
          ...(write && { [WRITE_HEADER]: "1" }),
          ...(batch.some(({ assistant }) => assistant) && { [ASSISTANT_HEADER]: "1" }),
        },
        body: JSON.stringify(batch.map(({ op, input }) => ({ op, input }))),
      },
      { write },
    );

    // A shifted batch could give a caller another entry of the same type.
    if (results.length !== batch.length) throw new PlatformError(200, write);

    // Collected across the batch, so twenty writes to one collection age its keys once.
    const aged: QueryKey[] = [];
    // Refused for want of a session, so not run and sent again once the editor signed in.
    const lapsed: Queued[] = [];

    results.forEach((result, index) => {
      const call = batch[index];

      if (!call) return;

      if (result.ok) {
        call.resolve(result.data);
        aged.push(...call.keys);
      } else if (result.error.code === "signedOut") {
        lapsed.push(call);
      } else {
        call.reject(toError(result.error));
      }
    });

    invalidate(aged);

    if (lapsed.length) await resend(lapsed);
  } catch (error) {
    // Where the CMS did not answer, a write may have landed all the same.
    if (error instanceof PlatformError) invalidate(batch.flatMap(({ keys }) => keys));

    for (const call of batch) call.reject(error);
  }
}

/** Sends calls again once the editor signed in, or fails them where nobody can be asked. */
async function resend(calls: Queued[]): Promise<void> {
  await waitForSignIn();
  await send(calls);
}

/** Runs one operation on the server, in the next batch to leave. */
export function call<K extends OperationName>(
  op: K,
  input: OperationInput<K>,
  assistant = false,
): Promise<OperationOutput<K>> {
  const { promise, resolve, reject } = Promise.withResolvers<OperationOutput<K>>();
  const queued: Queued = {
    op,
    input,
    assistant,
    keys: keysFor(op, input),
    // The registry types what the server answers this operation with.
    resolve: resolve as (data: unknown) => void,
    reject,
  };

  if (SENT_ALONE.has(op)) {
    const attempt = () =>
      new Promise<unknown>((resolve, reject) => void send([{ ...queued, resolve, reject }]));

    // Kept back in its place while a limit lasts, so a scan of many batches goes on where it was refused.
    void alone(() => retrying(attempt, (error) => retryDelayOf(error) || undefined)).then(
      queued.resolve,
      reject,
    );
  } else if (assistant) {
    // Alone too, as their header marks the whole request.
    void send([queued]);
  } else {
    queue.push(queued);
    schedule();
  }

  return promise;
}

/**
 * Ends the session. Sent past `apiFetch`, since a lapsed session is no reason
 * to sign in again only to sign out, and a refusal has to reach the caller.
 */
export async function signOut(): Promise<void> {
  const init: RequestInit = { method: "POST", credentials: "same-origin", redirect: "manual" };

  await cmsFetch(ok, apiUrl(API_LOGOUT), init, { bare: true });
  announceSignedOut();
}
