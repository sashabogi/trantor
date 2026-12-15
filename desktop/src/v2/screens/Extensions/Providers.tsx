import { Icon as UIIcon } from "../../ui/Icon";
// Model providers: the bottom bar's rows, one per provider, with the same value text (#14826).
import { Check } from "lucide-react";
import { ErrorState } from "../../ui/ErrorState";
import { Chip, Section } from "../..";
import { chipFrom, type BalanceRow } from "../../../features/fleet/balanceChips";
import { monogram } from "../../ui/identity";

const KIND = { windows: "plan windows", prepaid: "prepaid", quota: "quota", subscription: "subscription" } as const satisfies Record<BalanceRow["kind"], string>;

const nameOf = (p: BalanceRow) => p.label ?? p.provider;

export function ProvidersList({ providers, selected, onSelect, error, onRetry }: { error?: string | null; onRetry?: () => void; providers: BalanceRow[] | null; selected: string | null; onSelect: (p: BalanceRow) => void }) {
  return (
    <section aria-label="Model providers" className="flex min-w-0 flex-1 flex-col overflow-y-auto border-r border-[var(--v2-edge)]">
      <header className="border-b border-[var(--v2-edge)] p-3">
        <h2 className="m-0 text-v2-title font-[650]">Model providers</h2>
        <div className="mt-0.5 text-v2-body text-[var(--v2-muted)]">
          {error ? "Provider status unavailable" : providers === null ? "Reading providers..." : `${providers.length} connected, the same list as the bottom bar`}
        </div>
      </header>
      {error && <ErrorState title="Providers could not be read" detail={error} onRetry={onRetry} />}
      {!error && providers?.length === 0 && <div className="p-4 text-v2-base text-[var(--v2-muted)]">No providers report a plan or balance for this machine yet.</div>}
      <ul className="m-0 flex list-none flex-col gap-0.5 p-2">
        {(providers ?? []).map(p => {
          const chip = chipFrom(p);
          return (
            <li key={p.provider}>
              <button type="button" aria-label={`Open ${nameOf(p)}`} aria-current={selected === p.provider ? "true" : undefined} onClick={() => onSelect(p)}
                className={`v2-control flex w-full items-center gap-2.5 rounded-lg border px-2 py-[7px] text-left ${selected === p.provider ? "border-transparent border-l-[3px] border-l-[var(--v2-accent-text)] bg-[var(--v2-card-selected)]" : "border-transparent hover:bg-[var(--v2-panel)]"}`}>
                <span aria-hidden className="v2-mono flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-md bg-[var(--v2-panel-2)] text-v2-micro text-[var(--v2-text-2)]">{monogram(nameOf(p))}</span>
                <span className="min-w-0 flex-1 truncate text-v2-base">{nameOf(p)}</span>
                {selected === p.provider && <UIIcon icon={Check} size={16} aria-hidden />}<Chip>{KIND[p.kind]}</Chip>
                <span className="v2-mono text-v2-body text-[var(--v2-muted)]">{chip?.value ?? ""}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function ProviderDetail({ provider }: { provider: BalanceRow | null }) {
  if (!provider) return <section aria-label="Provider detail" className="flex w-[380px] shrink-0 items-center justify-center p-6 text-v2-base text-[var(--v2-muted)]">Select a provider to see its plan.</section>;
  const chip = chipFrom(provider);
  const rows: [string, string][] = [["Kind", KIND[provider.kind]], ["Status", chip?.tooltip ?? (provider.ok ? "on" : "unreachable")]];
  if (provider.plan) rows.push(["Plan", provider.plan]);
  if (provider.detail) rows.push(["Note", provider.detail]);
  return (
    <section aria-label={`${nameOf(provider)} detail`} className="flex w-[380px] shrink-0 flex-col gap-3 overflow-y-auto p-4">
      <h2 className="m-0 text-v2-title font-[650]">{nameOf(provider)}</h2>
      <Section title="Facts">
        <dl className="m-0 grid grid-cols-[96px_1fr] gap-y-1.5 text-v2-body">
          {rows.map(([k, v]) => (
            <div key={k} className="contents"><dt className="text-[var(--v2-muted)]">{k}</dt><dd className="m-0 break-words text-[var(--v2-text-2)]">{v}</dd></div>
          ))}
        </dl>
      </Section>
      <p className="m-0 text-v2-body text-[var(--v2-muted)]">Connect a provider in Settings, under Accounts and providers.</p>
    </section>
  );
}
