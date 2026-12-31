import type { OperationName } from "@/server/operations";

/**
 * Which operations only read.
 *
 * Everything the CMS does goes through one POST, so the HTTP method no longer
 * says whether a request changed anything. The assistant needs to know, which
 * neither invalidates caches nor reports a change for a read.
 * Typed against the registry, so a name that is not an operation does not compile.
 */
export const READ_ONLY_OPERATIONS: ReadonlySet<string> = new Set<OperationName>([
  "listEntries",
  "getEntryFields",
  "getEntry",
  "getSource",
  "getDeployment",
  "getChanges",
  "getChangeDetail",
  "listMedia",
  "scanReferences",
  "listTrash",
]);

export const isWriteOperation = (name: string): boolean => !READ_ONLY_OPERATIONS.has(name);

/** All an agent may do. The rest, such as publishing, is for the editor alone, so a tool using it does not compile. */
const AGENT_OPERATIONS = [
  "listEntries",
  "getEntryFields",
  "getEntry",
  "saveEntry",
  "deleteEntry",
  "renameEntry",
  "duplicateEntry",
  "reorderEntries",
  "getSource",
  "saveSource",
  "getChanges",
  "listMedia",
  "renameMedia",
  "deleteMedia",
  "scanReferences",
] as const satisfies readonly OperationName[];

export type AgentOperation = (typeof AGENT_OPERATIONS)[number];

const agentOperations: ReadonlySet<string> = new Set(AGENT_OPERATIONS);

/** Whether an agent may do this, which for a media change also takes a file of the draft, as any other is live at once. */
export const isAgentCall = (op: string, input: unknown): boolean =>
  agentOperations.has(op) &&
  !(
    isWriteOperation(op) &&
    typeof input === "object" &&
    input !== null &&
    "library" in input &&
    input.library !== "repo"
  );

/**
 * Files one request reads from the provider at most, keeping it within the host's subrequest limit,
 * and names in one batched read, well inside both providers' query limits.
 */
export const DETAIL_BATCH = 100;

/** Entries one request titles at most, fewer than a detail batch to spare the host's CPU time. */
export const FIELD_BATCH = 25;

/** Files one cleanup request trashes, each a copy and a delete, within the same limit. */
export const TRASH_BATCH = 8;

/**
 * How long cleanup spares an object-store file since its upload, covering one whose entry is not saved yet.
 * It is no measure of when content stopped using the file, so a rollback may need it restored from the trash.
 */
export const UNUSED_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
