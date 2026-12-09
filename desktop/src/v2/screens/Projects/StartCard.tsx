import { EmptyState } from "../../ui/EmptyState";

export function StartCard({ onStart }: { onStart?: () => void }) {
  return <div className="flex h-full min-h-0 items-center justify-center p-6">
    <section aria-label="Start a project" className="w-[420px] max-w-full rounded-xl bg-[var(--v2-panel)]">
      <EmptyState title="No projects yet" description="Start Blank to describe what to build, or From a brief to review a PRD with the crew."
        action={onStart ? { label: "Start a project", onClick: onStart } : undefined} />
    </section>
  </div>;
}
