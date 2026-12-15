import type { ReactNode } from "react";

export function PageHeader({ title, subtitle, actions, className = "" }: {
  title: ReactNode;
  subtitle: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <header data-page-header className={`flex flex-wrap items-end gap-3 ${className}`.trim()}>
      <div className="min-w-0 flex-1">
        <h1 className="m-0 text-v2-display font-semibold tracking-[-0.01em]">{title}</h1>
        <p className="m-0 mt-1 text-v2-reading text-[var(--v2-muted)]">{subtitle}</p>
      </div>
      {actions && <div data-page-header-actions className="flex shrink-0 items-center gap-2">{actions}</div>}
    </header>
  );
}
