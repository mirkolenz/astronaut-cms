import { z } from "astro/zod";
import type { OperationName, OperationOutput } from "@/server/operations";
import { ALL_FORMATS } from "@/shared/types";
import { isRecord } from "@/shared/field-schema";
import { failureBodySchema } from "@/client/lib/failure";

export const ok = z.object({ ok: z.literal(true) });
export const batchResponse = z.array(
  z.discriminatedUnion("ok", [
    ok.extend({ data: z.unknown() }),
    failureBodySchema.extend({ ok: z.literal(false) }),
  ]),
);

const text = z.string();
const format = z.enum(ALL_FORMATS);
const version = text.optional();
const saved = ok.extend({ version });
const entry = z.object({ collection: text, id: text });
const review = z.object({
  text: text.optional(),
  url: text.optional(),
  image: text.optional(),
  size: z.number().optional(),
});

// Each parser has to produce the result of its server operation, including future additions.
export const outputs: { [K in OperationName]: z.ZodType<OperationOutput<K>> } = {
  listEntries: z.array(
    entry.extend({
      format,
      path: text,
      title: text.optional(),
      blob: text.optional(),
    }),
  ),
  getEntryFields: z.array(
    z
      .object({
        id: text,
        blob: text.optional(),
        title: text.optional(),
        key: z.union([text, z.number()]).optional(),
      })
      .transform(({ id, blob, title, key }) => ({ id, blob, title, key })),
  ),
  getEntry: z.object({
    id: text,
    path: text,
    data: z.custom<Record<string, unknown>>(isRecord),
    body: text,
    format,
    version,
  }),
  saveEntry: saved,
  deleteEntry: ok,
  renameEntry: ok,
  duplicateEntry: ok,
  reorderEntries: ok,
  getFileLayout: z.object({ layout: z.enum(["array", "object"]), version }),
  getSource: z.object({ path: text, content: text, version }),
  saveSource: saved,
  getDeployment: z
    .object({
      revision: text.optional(),
      state: z.enum(["idle", "queued", "pending", "success", "failure", "unknown"]),
      url: text.optional(),
    })
    .nullable(),
  buildBranch: ok,
  getChanges: z.object({
    changes: z.array(
      z.object({
        path: text,
        kind: z.enum(["added", "modified", "deleted", "renamed"]),
        previousPath: text.optional(),
        version,
        preReviewed: z.boolean().optional(),
      }),
    ),
    digest: text,
    branch: text.optional(),
    revision: text.optional(),
    behind: z.boolean(),
  }),
  getChangeDetail: z.object({
    before: review.optional(),
    after: review.optional(),
    title: text.optional(),
    fields: z.array(
      z.object({
        record: text.optional(),
        field: text.optional(),
        label: text.optional(),
        order: z.boolean().optional(),
        before: z.union([text, z.boolean()]).optional(),
        after: z.union([text, z.boolean()]).optional(),
      }),
    ),
  }),
  publish: ok,
  update: ok,
  discard: ok,
  listMedia: z.array(
    z.object({
      path: text,
      size: z.number().optional(),
      version,
      modified: z.number().optional(),
    }),
  ),
  getMediaSizes: z.record(text, z.number()),
  beginUpload: z.discriminatedUnion("direct", [
    z.object({ path: text, direct: z.literal(false) }),
    z.object({ path: text, direct: z.literal(true), url: text, headers: z.record(text, text) }),
  ]),
  renameMedia: ok.extend({ path: text }),
  replaceMedia: ok,
  deleteMedia: ok,
  trashUnusedMedia: z.object({ trashed: z.array(text) }),
  listTrash: z.array(z.object({ id: text, path: text, size: z.number(), deletedAt: z.number() })),
  restoreMedia: ok,
  purgeTrash: ok,
  scanReferences: z.object({
    total: z.int().nonnegative(),
    revision: text,
    sources: z.array(text),
    files: z.array(
      z.object({
        path: text,
        blob: text.optional(),
        text,
        entries: z.array(entry.extend({ format: format.optional() })),
      }),
    ),
  }),
};
