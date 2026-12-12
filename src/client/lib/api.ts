/**
 * The CMS server, as the admin sees it: one typed call per operation and nothing
 * else. There is no provider SDK here, no token, and no way to name a repository
 * path. The browser can ask for exactly what the operation registry offers.
 *
 * The types come from the registry itself (`import type`, so none of the server
 * reaches this bundle), which is what keeps the two from drifting: adding an
 * operation makes it callable here, and changing its input breaks the call site.
 *
 * Calls made in the same tick travel together. Opening an entry asks for the
 * listing, the entry, the file layout and the state of the changeset, and those
 * are four queries React Query starts at once. As four requests they were four
 * function invocations, four cold starts and four repository trees. As one they
 * are one of each, because the server runs a batch against a single context.
 */
import type {
  OperationInput,
  OperationName,
  OperationOutput,
  OperationResult,
} from "@/server/operations";
import { API_LOGOUT, API_RPC, MAX_BATCH_OPS } from "@/shared/auth";
import { ContentValidationError } from "@/shared/diagnostics";
import { readFailure, type Failure } from "@/shared/errors";
import { WRITE_HEADER } from "@/shared/http";
import { isWriteOperation } from "@/shared/operations";
import { CmsError } from "@/client/lib/errors";
import { invalidate, keysFor, type QueryKey } from "@/client/lib/query-keys";
import { waitForSignIn } from "@/client/lib/reauth";
import { apiFetch, apiUrl } from "@/client/lib/routes";

/**
 * A refusal as the thing the caller catches. One place, so a refusal that ended
 * the whole request and one that ended a single operation inside a batch reach
 * the UI as the same error.
 */
function toError(failure: Failure): Error {
  // A refusal the content itself caused keeps its findings, so the editor and
  // the assistant both learn what to fix rather than that something failed.
  if (failure.validation?.length) return new ContentValidationError(failure.validation);

  return new CmsError(failure);
}

/** The refusal a response that is not ok carries, an answer the CMS did not send reading as an upstream failure. */
async function refusal(response: Response): Promise<Error> {
  return toError(
    (await readFailure(response)) ?? {
      code: "upstream",
      message: `Request failed (${response.status})`,
    },
  );
}

/**
 * The CMS's own response envelope, unwrapped. Used by the routes that answer one
 * thing, the media upload proxy, so a refusal the content caused reads there
 * exactly as it does for an operation.
 */
export async function unwrap<T>(response: Response): Promise<T> {
  if (response.ok) return response.json() as Promise<T>;

  throw await refusal(response);
}

/** One call waiting for the batch it will travel in. */
interface Queued {
  op: OperationName;
  input: unknown;
  /** What the operation ages once it succeeded. */
  keys: QueryKey[];
  resolve: (data: unknown) => void;
  reject: (error: unknown) => void;
}

const queue: Queued[] = [];

/**
 * A macrotask rather than a microtask: React Query starts a mounted view's
 * queries across the render and the effects that follow it, and a microtask
 * would close the batch in between.
 */
function schedule(): void {
  if (queue.length === 1) setTimeout(flush);
}

function flush(): void {
  // Taken out of the queue rather than copied, so what did not fit is simply
  // what is left. That needs its own tick claimed, because `schedule` only ever
  // fires on an empty queue.
  const batch = queue.splice(0, MAX_BATCH_OPS);

  if (queue.length) setTimeout(flush);

  void send(batch);
}

async function send(batch: Queued[]): Promise<void> {
  try {
    const response = await apiFetch(apiUrl(API_RPC), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        // Only the caller knows whether this POST changes anything; `astro dev`
        // reads it to keep a save from reloading the page out from under you.
        ...(batch.some(({ op }) => isWriteOperation(op)) && { [WRITE_HEADER]: "1" }),
      },
      body: JSON.stringify(batch.map(({ op, input }) => ({ op, input }))),
    });

    // A failure of the request itself, such as the whole batch being refused,
    // belongs to every call in it.
    if (!response.ok) throw await refusal(response);

    const results = (await response.json()) as OperationResult[];
    // Collected across the batch rather than applied per call, so twenty writes
    // to one collection age its keys once. Here rather than at the call sites,
    // so a write ages what it changed whoever made it: a mutation hook, the
    // assistant, or an agent reaching the same tools over WebMCP.
    const aged: (readonly unknown[])[] = [];
    // Calls the provider refused for want of a session, which did not run and
    // can be sent again once the editor signed in.
    const lapsed: Queued[] = [];

    batch.forEach((call, index) => {
      const result = results[index];

      if (!result) {
        call.reject(
          new CmsError({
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
    for (const call of batch) call.reject(err);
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
): Promise<OperationOutput<K>> {
  const { promise, resolve, reject } = Promise.withResolvers<OperationOutput<K>>();

  queue.push({
    op,
    input,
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
  const response = await fetch(apiUrl(API_LOGOUT), {
    method: "POST",
    credentials: "same-origin",
    redirect: "manual",
  });

  // An access proxy in front of the site answers with a redirect to its own sign-out.
  if (!response.ok && response.type !== "opaqueredirect") throw await refusal(response);
}
