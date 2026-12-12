import { Fragment } from "react";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/client/components/ui/breadcrumb";

/** A step on the way back out of what `current` shows. */
export interface ButtonCrumb {
  label: string;
  onSelect: () => void;
}

export function ButtonBreadcrumbs({
  crumbs,
  current,
}: {
  crumbs: readonly ButtonCrumb[];
  current: string;
}) {
  return (
    <Breadcrumb>
      <BreadcrumbList className="text-xs">
        {crumbs.map((crumb, index) => (
          <Fragment key={index}>
            <BreadcrumbItem className="min-w-0">
              <BreadcrumbLink asChild>
                <button type="button" className="max-w-40 truncate" onClick={crumb.onSelect}>
                  {crumb.label}
                </button>
              </BreadcrumbLink>
            </BreadcrumbItem>
            <BreadcrumbSeparator />
          </Fragment>
        ))}
        <BreadcrumbItem>
          <BreadcrumbPage>{current}</BreadcrumbPage>
        </BreadcrumbItem>
      </BreadcrumbList>
    </Breadcrumb>
  );
}
