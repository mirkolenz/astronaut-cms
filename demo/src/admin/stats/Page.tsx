import { collectionLabel, PageHeader, usePageQuery } from "astronaut-cms/admin";
import { Badge } from "astronaut-cms/ui/badge";
import { Item, ItemActions, ItemContent, ItemGroup, ItemTitle } from "astronaut-cms/ui/item";
import { counts } from "@/admin/stats/schemas";

// A page of the site in the admin, its data from its own handler. Built from the
// admin's components alone, so it needs no stylesheet, and the demo no Tailwind.
export default function StatsPage() {
  const data = usePageQuery({ output: counts });

  return (
    <>
      <PageHeader title="Statistics" description="Entries per collection." />
      <ItemGroup>
        {data.map(({ collection, entries }) => (
          <Item key={collection} variant="outline" role="listitem">
            <ItemContent>
              <ItemTitle>{collectionLabel(collection)}</ItemTitle>
            </ItemContent>
            <ItemActions>
              <Badge variant="secondary">{entries}</Badge>
            </ItemActions>
          </Item>
        ))}
      </ItemGroup>
    </>
  );
}
