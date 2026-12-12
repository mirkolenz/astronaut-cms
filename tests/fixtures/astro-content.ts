// Stand-in for astro's `astro:content`, holding a few collections in memory.
// Each mentors the other, a cycle, and tests may edit them to see what changes.
export const team = {
  alice: { data: { role: "Design", mentor: { collection: "team", id: "bob" } } },
  bob: { data: { role: "Code", mentor: { collection: "team", id: "alice" } } },
};

const store: Record<string, Record<string, { data: object }>> = {
  texts: { "de/site": { data: {} }, "en/site": { data: {} }, "de/legal": { data: {} } },
  team,
};

export async function getEntry(collection: string, id: string) {
  const entry = store[collection]?.[id];

  return entry && { id, collection, ...entry };
}
