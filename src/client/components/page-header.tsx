import type { ReactNode } from "react";

interface PageHeaderProps {
  title: ReactNode;
  description?: ReactNode;
  /** Rendered below the description, e.g. a locale switcher. */
  children?: ReactNode;
  actions?: ReactNode;
}

export function PageHeader({ title, description, children, actions }: PageHeaderProps) {
  return (
    <div className="mb-6 short:mb-3 flex shrink-0 flex-wrap items-start justify-between gap-4">
      <div className="min-w-0 wrap-anywhere">
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        {description && <p className="mt-1 text-sm text-muted-foreground">{description}</p>}
        {children && <div className="mt-3">{children}</div>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}
