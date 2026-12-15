import { Icon as UIIcon } from "../../ui/Icon";
// Agent tools (MCP), Skills and Plugins: what trantor extensions reports, grouped by harness, with a detail pane (#14826).
import { invoke } from "@tauri-apps/api/core";
import { useState } from "react";
import { Button, Chip, Section } from "../..";
import { Check, CircleX, Square } from "lucide-react";
import { ErrorState } from "../../ui/ErrorState";
import { AddMcp, ItemActions, ActionResult } from "./Actions";
import { monogram } from "../../ui/identity";
import { HEALTH_LABEL, failureLine, hasError, isEnabled, itemKey, itemsOf, rowKeys, sourcePlugin, type InstalledItem, type InventoryError, type InventoryKind, type InventoryState } from "./inventory";

const TITLE = { mcp: "Agent tools (MCP)", skills: "Skills", plugins: "Plugins" } as const satisfies Record<InventoryKind, string>;
const NOUN = { mcp: "MCP servers", skills: "skills", plugins: "plugins" } as const satisfies Record<InventoryKind, string>;

type ListProps = { kind: InventoryKind; inventory: InventoryState; selectedKey: string | null; onSelect: (x: InstalledItem) => void; secondaryAdd?: boolean };

export function InstalledList({ kind, inventory, selectedKey, onSelect, secondaryAdd }: ListProps) {
  const { data, failure, loading, checking, checkHealth } = inventory;
  const items = itemsOf(data, kind);
  const keys = rowKeys(items);
  const keyed = items.map((x, i) => ({ x, key: keys[i] }));
  const harnesses = data?.harnesses ?? [];
  const groups = [...new Set(items.map(x => x.item.harness))].map(h => ({
    id: h, label: harnesses.find(x => x.id === h)?.label ?? h, rows: keyed.filter(r => r.x.item.harness === h),
  }));
  return (
    <section aria-label={TITLE[kind]} className="flex min-w-0 flex-1 flex-col overflow-y-auto border-r border-[var(--v2-edge)]">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--v2-edge)] p-3">
        <div>
          <h2 className="m-0 text-v2-title font-[650]">{TITLE[kind]}</h2>
          <div className="mt-0.5 text-v2-body text-[var(--v2-muted)]">
            {data ? `${items.length} ${NOUN[kind]} on ${data.machine}` : loading ? "Reading what is installed..." : ""}
          </div>
        </div>
        {kind === "mcp" && (
          <div className="ml-auto flex flex-wrap items-center gap-2">
          <Button variant="secondary" onClick={checkHealth} disabledReason={checking ? "Checking health..." : !data ? "Nothing to check yet" : undefined}>
            {checking ? "Checking..." : "Check health"}
          </Button>
          <AddMcp inventory={inventory} secondary={secondaryAdd} />
          </div>
        )}
      </header>
      {!selectedKey && <ActionResult result={inventory.result} />}
      {failure && <ErrorState title={failureLine(failure)} stale={!!data} action={checking ? undefined : { label: "Retry", onClick: checkHealth }} />}
      {data?.errors.map(e => (
        <p key={e.source} className="mx-3 mt-2 mb-0 text-v2-body text-[var(--v2-muted)]">
          Could not read <span className="v2-mono text-[var(--v2-text-2)]">{e.source}</span>: {e.message}
        </p>
      ))}
      {data && items.length === 0 && <div className="p-4 text-v2-base text-[var(--v2-muted)]">No {NOUN[kind]} are installed for any agent on this machine.</div>}
      {groups.map(g => (
        <div key={g.id} className="px-2 pt-3">
          <div className="flex items-center justify-between px-1.5 pb-1 text-v2-small font-semibold tracking-wide text-[var(--v2-muted)]">
            <span>{g.label.toUpperCase()}</span><span>{g.rows.length}</span>
          </div>
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
            {g.rows.map(r => <Row key={r.key} x={r.x} errors={data?.errors ?? []} selected={itemKey(r.x) === selectedKey} onSelect={onSelect} />)}
          </ul>
        </div>
      ))}
    </section>
  );
}

function Row({ x, errors, selected, onSelect }: { x: InstalledItem; errors: InventoryError[]; selected: boolean; onSelect: (x: InstalledItem) => void }) {
  const on = isEnabled(x);
  const bad = hasError(x, errors);
  const via = sourcePlugin(x);
  return (
    <li>
      <button type="button" aria-label={`Open ${x.item.name}`} onClick={() => onSelect(x)} aria-current={selected ? "true" : undefined}
        className={`v2-control flex w-full items-center gap-2.5 rounded-lg border px-2 py-[7px] text-left ${selected ? "border-transparent border-l-[3px] border-l-[var(--v2-accent-text)] bg-[var(--v2-card-selected)]" : "border-transparent hover:bg-[var(--v2-panel)]"}`}>
        <span aria-hidden className="v2-mono flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-md bg-[var(--v2-panel-2)] text-v2-micro text-[var(--v2-text-2)]">{monogram(x.item.name)}</span>
        <span className={`min-w-0 flex-1 truncate text-v2-base ${on ? "text-[var(--v2-text)]" : "text-[var(--v2-muted)]"}`}>
          {x.item.name}{via && <span className="text-[var(--v2-muted)]"> · {via}</span>}
        </span>
        {selected && <UIIcon icon={Check} size={16} aria-hidden />}
        <Chip>{x.item.scope}</Chip>
        {!on && <Chip icon={<UIIcon icon={Square} size={12} aria-hidden />}>off</Chip>}
        {bad && <span aria-label="has an error" className="flex items-center gap-1 text-[var(--v2-bad)]"><UIIcon icon={CircleX} size={16} aria-hidden />Failed</span>}
      </button>
    </li>
  );
}

function Reveal({ path }: { path: string }) {
  const [error, setError] = useState<string | null>(null);
  const reveal = async () => {
    try { await invoke("open_code", { target: path, kind: "reveal" }); setError(null); } catch (e) { setError(String(e)); }
  };
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-start gap-2">
        <span className="v2-mono min-w-0 flex-1 break-all text-v2-body text-[var(--v2-text-2)]">{path}</span>
        <Button variant="quiet" onClick={() => void reveal()}>Reveal in Finder</Button>
      </div>
      {error && <span className="text-v2-body text-[var(--v2-muted)]">{error}</span>}
    </div>
  );
}

function Facts({ rows }: { rows: [string, string][] }) {
  return (
    <dl className="m-0 grid grid-cols-[104px_1fr] gap-y-1.5 text-v2-body">
      {rows.map(([k, v]) => (
        <div key={k} className="contents"><dt className="text-[var(--v2-muted)]">{k}</dt><dd className="m-0 break-words text-[var(--v2-text-2)]">{v}</dd></div>
      ))}
    </dl>
  );
}

function factsOf(x: InstalledItem): [string, string][] {
  const via = x.kind === "plugins" ? null : x.item.plugin;
  const base: [string, string][] = [["Agent", x.item.harness], ["Scope", via ? `${x.item.scope} (${via})` : x.item.scope]];
  if (x.kind === "mcp") {
    const m = x.item;
    const run = m.command ? [m.command, ...m.args].join(" ") : m.url ?? "not set";
    return [...base, ["Transport", m.transport], [m.command ? "Command" : "URL", run], ["Env keys", m.envKeys.length ? m.envKeys.join(", ") : "none"],
      ["Enabled", m.enabled ? "yes" : "no"], ["Health", HEALTH_LABEL[m.health]]];
  }
  if (x.kind === "skills") {
    return x.item.linkedFrom ? [...base, ["Linked from", x.item.linkedFrom]] : base;
  }
  const p = x.item;
  const pr = p.provides;
  const provides = [`${pr.skills} skills`, `${pr.commands} commands`, `${pr.agents} agents`, `${pr.mcp} MCP servers`, pr.hooks ? "hooks" : "no hooks"].join(", ");
  const rows: [string, string][] = [...base, ["Marketplace", p.marketplace], ["Version", p.version ?? "unknown"], ["Enabled", p.enabled ? "yes" : "no"], ["Provides", provides]];
  if (p.lastUpdated) rows.push(["Updated", new Date(p.lastUpdated).toLocaleDateString("en-US")]);
  return rows;
}

export function InstalledDetail({ x, inventory }: { x: InstalledItem | null; inventory: InventoryState }) {
  if (!x) return <section aria-label="Installed detail" className="flex w-[380px] shrink-0 items-center justify-center p-6 text-v2-base text-[var(--v2-muted)]">Select a row to see where it comes from.</section>;
  const path = x.kind === "mcp" ? x.item.source : x.kind === "skills" ? x.item.path : x.item.installPath;
  const description = x.kind === "mcp" ? null : x.item.description;
  return (
    <section aria-label={`${x.item.name} detail`} className="flex w-[380px] shrink-0 flex-col gap-3 overflow-y-auto p-4">
      <header>
        <h2 className="m-0 text-v2-title font-[650]">{x.item.name}</h2>
        {description && <p className="mt-1.5 mb-0 text-v2-base text-[var(--v2-text-2)]">{description}</p>}
      </header>
      {x.kind === "mcp" && x.item.health === "failed" && <ErrorState title="Health check failed" detail="Check the server connection and configuration, then retry the health check." action={inventory.checking ? undefined : { label: "Retry", onClick: inventory.checkHealth }} />}
      <ItemActions key={itemKey(x)} x={x} inventory={inventory} />
      <ActionResult result={inventory.result} />
      <Section title="Source"><Reveal path={path} /></Section>
      <Section title="Facts"><Facts rows={factsOf(x)} /></Section>
    </section>
  );
}
