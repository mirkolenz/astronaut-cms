import { z } from "astro/zod";

/** The number of entries of each collection, as the handler answers and the page reads it. */
export const counts = z.array(z.object({ collection: z.string(), entries: z.number() }));

export type Counts = z.infer<typeof counts>;
