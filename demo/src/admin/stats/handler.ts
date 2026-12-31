import { getCollection } from "astro:content";
import { defineHandler } from "astronaut-cms/config";
import { collections } from "@/content.config";
import type { Counts } from "@/admin/stats/schemas";

const isCollection = (name: string): name is keyof typeof collections => name in collections;

// Runs on the server behind the CMS sign-in, so it may read anything the site can.
export default defineHandler(async () => {
  const names = Object.keys(collections).filter(isCollection);
  const answer: Counts = await Promise.all(
    names.map(async (collection) => ({
      collection,
      entries: (await getCollection(collection)).length,
    })),
  );

  return Response.json(answer);
});
