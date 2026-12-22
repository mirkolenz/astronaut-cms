/**
 * The CMS server, as the admin sees it: one typed call per operation, typed by the
 * operation registry itself so the two cannot drift.
 *
 * Calls made in the same tick travel together, as the server runs a batch against
 * a single context, which saves cold starts and repository reads.
 */
import type { QueryKey } from "@tanstack/react-query";
import i18n from "i18next";
import type {
  OperationInput,
  OperationName,
  OperationOutput,
  OperationResult,
} from "@/server/operations";
import { ANSWER_HEADER, ANSWERED, API_LOGOUT, API_RPC, MAX_BATCH_OPS } from "@/shared/auth";
import { ContentValidationError } from "@/shared/diagnostics";
import { readFailure, type Failure } from "@/shared/errors";
import { WRITE_HEADER } from "@/shared/http";
import { isWriteOperation } from "@/shared/operations";
import { CmsError, contactName, PlatformError, reached } from "@/client/lib/errors";
import { invalidate, keysFor } from "@/client/lib/query-keys";
import { announceSignedOut, waitForSignIn } from "@/client/lib/reauth";
import { apiFetch, apiUrl } from "@/client/lib/routes";

/** A refusal as the error the caller catches, the same for a whole request and for one operation of a batch. */
function toError(failure: Failure): Error {
  // A refusal the content caused keeps its findings, so the caller learns what to fix.
  if (failure.validation?.length) return new ContentValidationError(failure.validation);

  if (failure.code !== "internal") return new CmsError(failure);

  const contact = i18n.t(($) => $.errors.askContact, { contact: contactName() });

  return new CmsError({ ...failure, message: `${failure.message} ${contact}` });
}

/** The refusal a response that is not ok carries. */
async function refusal(response: Response, write = false): Promise<Error> {
  // Every CMS answer carries the header. A host refusing a body's size is told apart by its status.
  if (!response.headers.has(ANSWER_HEADER) && response.status !== 413) {
    return new PlatformError(response.status, write);
  }

  return toError(
    (await readFailure(response)) ?? {
      code: "upstream",
      message: `Request failed (${response.status})`,
    },
  );
}

/** The CMS's own response envelope, unwrapped, for a route that answers one thing such as the upload proxy. */
export async function unwrap<T>(response: Response, write = false): Promise<T> {
  if (response.ok) return reached(response.json() as Promise<T>, response.status, write);

  throw await refusal(response, write);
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
  try {
    const response = await reached(
      apiFetch(apiUrl(API_RPC), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          // `astro dev` reads this to keep a save from reloading the page.
          ...(batch.some(({ op }) => isWriteOperation(op)) && { [WRITE_HEADER]: "1" }),
        },
        body: JSON.stringify(batch.map(({ op, input, assistant }) => ({ op, input, assistant }))),
      }),
    );

    // A failure of the request itself, such as the whole batch being refused,
    // belongs to every call in it.
    if (!response.ok) throw await refusal(response);

    const results = await reached(response.json() as Promise<OperationResult[]>, response.status);
    // Collected across the batch, so twenty writes to one collection age its keys once.
    const aged: QueryKey[] = [];
    // Refused for want of a session, so not run and sent again once the editor signed in.
    const lapsed: Queued[] = [];

    batch.forEach((call, index) => {
      const result = results[index];

      if (!result) {
        call.reject(
          toError({
            code: "internal",
            message: "The server answered with fewer results than operations.",
          }),
        );
      } else if (result.ok) {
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
  } catch (err) {
    await fail(batch, err);
  }
}

/**
 * Fails a batch as a whole. Where the CMS did not answer, the batch may have asked too much of the host
 * at once, so its reads are sent again one by one. A write may have landed, so it is not.
 */
async function fail(batch: Queued[], error: unknown): Promise<void> {
  if (!(error instanceof PlatformError)) {
    for (const call of batch) call.reject(error);

    return;
  }

  invalidate(batch.flatMap(({ keys }) => keys));

  const alone: Queued[] = [];

  for (const call of batch) {
    if (isWriteOperation(call.op)) {
      call.reject(new PlatformError(error.status, true, { cause: error }));
    } else if (batch.length > 1 && error.status !== 429) {
      // A 429 is the host's quota, which more requests only meet again.
      alone.push(call);
    } else {
      call.reject(error);
    }
  }

  for (const call of alone) await send([call]);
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

  queue.push({
    op,
    input,
    assistant,
    keys: keysFor(op, input),
    resolve: resolve as (data: unknown) => void,
    reject,
  });
  schedule();

  return promise;
}

/**
 * Ends the session. Sent past `apiFetch`, since a lapsed session is no reason
 * to sign in again only to sign out, and a refusal has to reach the caller.
 */
export async function signOut(): Promise<void> {
  const response = await reached(
    fetch(apiUrl(API_LOGOUT), { method: "POST", credentials: "same-origin", redirect: "manual" }),
  );

  if (!response.ok || response.headers.get(ANSWER_HEADER) !== ANSWERED) {
    throw await refusal(response);
  }

  announceSignedOut();
}
