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
interface ButtonCrumb {
  label: string;
  onSelect: () => void;
}

export function ButtonBreadcrumbs({
  label,
  crumbs,
  current,
}: {
  /** Tells it apart from the breadcrumbs of the page. */
  label: string;
  crumbs: readonly ButtonCrumb[];
  current: string;
}) {
  return (
    <Breadcrumb aria-label={label}>
      <BreadcrumbList className="text-xs">
        {crumbs.map((crumb, index) => (
          <Fragment key={index}>
            <BreadcrumbItem className="min-w-0">
              <BreadcrumbLink
                render={<button type="button" onClick={crumb.onSelect} />}
                className="max-w-40 truncate pointer-coarse:py-3"
              >
                {crumb.label}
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
