import { Icon as UIIcon } from "../../ui/Icon";
// Left rail: categories, the installed list with health dots, and the who-installs note (#13993).
import { Check, CircleX, CircleCheck, TriangleAlert } from "lucide-react";
import { useEffect, useState } from "react";
import type { HubClient } from "../../../shared/api/client";
import type { BalanceRow } from "../../../features/fleet/balanceChips";
import { readBalances, visibleBalanceRows } from "../../shell/useBalances";
import { monogram } from "../../ui/identity";
import { HEALTH_LABEL, hasError, itemsOf, rowKeys, type InstalledItem, type Inventory, type InventoryKind } from "./inventory";

export type Category = "all" | "editor" | "mcp" | "skills" | "plugins" | "providers";

const CATEGORIES: { id: Category; label: string }[] = [
  { id: "all", label: "Everything" },
  { id: "editor", label: "Editor extensions" },
  { id: "mcp", label: "Agent tools (MCP)" },
  { id: "skills", label: "Skills" },
  { id: "plugins", label: "Plugins" },
  { id: "providers", label: "Model providers" },
];

type Health = "ok" | "warn" | "bad";
const DOT = { ok: "var(--v2-ok)", warn: "var(--v2-warn)", bad: "var(--v2-bad)" } as const satisfies Record<Health, string>;
const DOT_LABEL = { ok: "on", warn: "running low", bad: "failed to read" } as const satisfies Record<Health, string>;

function providerHealth(e: BalanceRow): Health {
  if (!e.ok) return "bad";
  return e.low ? "warn" : "ok";
}

/** Model providers: the bottom bar's own read and row filter, so the two lists always match (#14826). */
export function useProviders(client: HubClient) {
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [entries, setEntries] = useState<BalanceRow[] | null>(null);
  useEffect(() => {
    let alive = true;
    setError(null);
    readBalances(client).then(r => { if (alive) setEntries(visibleBalanceRows(r)); }).catch(e => { if (alive) setError(String(e)); });
    return () => { alive = false; };
  }, [client, attempt]);
  return { entries, error, retry: () => setAttempt(n => n + 1) };
}

type RailProps = {
  category: Category; onCategory: (c: Category) => void;
  openVsxTotal: number | null; providers: BalanceRow[] | null; inventory: Inventory | null;
};

const INVENTORY_KINDS: InventoryKind[] = ["mcp", "skills", "plugins"];

function failingCount(providers: BalanceRow[] | null, inventory: Inventory | null): number {
  const bad = providers?.filter(p => providerHealth(p) === "bad").length ?? 0;
  if (!inventory) return bad;
  return bad + INVENTORY_KINDS.flatMap(k => itemsOf(inventory, k)).filter(x => hasError(x, inventory.errors)).length;
}

export function Rail({ category, onCategory, openVsxTotal, providers, inventory }: RailProps) {
  const failing = failingCount(providers, inventory);
  const needsAuth = inventory?.mcp.filter(row => row.health === "needs-auth").length ?? 0;
  const count = (c: Category): string => {
    if (c === "editor") return openVsxTotal === null ? "Open VSX" : `${openVsxTotal.toLocaleString("en-US")} on Open VSX`;
    if (c === "providers") return providers ? String(providers.length) : "";
    if (c === "mcp" || c === "skills" || c === "plugins") return inventory ? String(itemsOf(inventory, c).length) : "";
    if (c === "all") return providers && inventory ? String(providers.length + INVENTORY_KINDS.reduce((n, k) => n + itemsOf(inventory, k).length, 0)) : "";
    return "";
  };
  return (
    <aside aria-label="Extension categories" className="flex w-[232px] shrink-0 flex-col gap-1 overflow-y-auto border-r border-[var(--v2-edge)] bg-[var(--v2-chrome)] p-3">
      <div className="px-1.5 pb-2">
        <h1 className="m-0 text-v2-title font-[650]">Extensions and tools</h1>
        <div className="mt-0.5 text-v2-body text-[var(--v2-muted)]">for your editor and for your agents</div>
      </div>
      {CATEGORIES.map(c => (
        <button key={c.id} type="button" aria-current={category === c.id ? "page" : undefined} onClick={() => onCategory(c.id)}
          className={`v2-control flex items-center justify-between gap-2 rounded-lg border-l-[3px] px-2.5 py-[7px] text-left text-v2-base ${category === c.id ? "border-[var(--v2-accent-text)] bg-[var(--v2-card-selected)] text-[var(--v2-text)]" : "border-transparent text-[var(--v2-text-2)] hover:bg-[var(--v2-panel-2)]"}`}>
          <span className="flex items-center gap-1">{c.label}{category === c.id && <UIIcon icon={Check} size={14} aria-hidden />}</span>
          <span className="text-v2-small text-[var(--v2-muted)]">{count(c.id)}</span>
        </button>
      ))}
      <div className="mt-3 flex items-center justify-between px-1.5 text-v2-small font-semibold tracking-wide text-[var(--v2-muted)]">
        <span>INSTALLED</span>
        <span>
          {needsAuth > 0 && <span>{needsAuth} need sign-in</span>}
          {needsAuth > 0 && failing > 0 && " · "}
          {failing > 0 && <span className="text-[var(--v2-bad)]">{failing} failed</span>}
        </span>
      </div>
      <InstalledList providers={providers} inventory={inventory} onCategory={onCategory} />
      <div className="mt-auto rounded-lg border border-[var(--v2-edge)] bg-[var(--v2-panel)] p-2.5 text-v2-body leading-snug text-[var(--v2-muted)]">
        Only you install. Seats can ask for a tool; it lands in your Inbox.
      </div>
    </aside>
  );
}

function Dot({ h }: { h: Health }) {
  const Icon = h === "bad" ? CircleX : h === "warn" ? TriangleAlert : CircleCheck;
  return <span className="flex items-center gap-1 text-v2-small" style={{ color: DOT[h] }}><UIIcon icon={Icon} size={14} aria-hidden />{DOT_LABEL[h]}</span>;
}

function Item({ name, h, sub }: { name: string; h: Health | null; sub?: string }) {
  return (
    <li className="flex items-center gap-2 px-1.5 py-[5px] text-v2-base">
      <span aria-hidden className="v2-mono flex h-[22px] w-[22px] items-center justify-center rounded-md bg-[var(--v2-panel-2)] text-v2-micro text-[var(--v2-text-2)]">{monogram(name)}</span>
      <span className="min-w-0 flex-1 truncate">{name}</span>
      {sub && <span className="text-v2-small text-[var(--v2-muted)]">{sub}</span>}
      {h && <Dot h={h} />}
    </li>
  );
}

const KIND_LABEL = { mcp: "Agent tools (MCP)", skills: "Skills", plugins: "Plugins" } as const satisfies Record<InventoryKind, string>;

/** Why a row needs attention, in a word or two. */
function attentionOf(x: InstalledItem): string {
  if (x.kind === "mcp" && x.item.health === "failed") return HEALTH_LABEL.failed;
  if (x.kind === "mcp" && x.item.health === "needs-auth") return HEALTH_LABEL["needs-auth"];
  return "unreadable";
}

/** Providers by name, a count per kind, then only what needs attention: a failing or signed-out MCP server, a file that did not parse (#14826). */
function InstalledList({ providers, inventory, onCategory }: { providers: BalanceRow[] | null; inventory: Inventory | null; onCategory: (c: Category) => void }) {
  if (providers === null && inventory === null) return <div className="px-1.5 text-v2-body text-[var(--v2-muted)]">Reading what is installed...</div>;
  const counts = INVENTORY_KINDS.map(k => ({ kind: k, n: itemsOf(inventory, k).length })).filter(c => c.n > 0);
  if ((providers?.length ?? 0) + counts.length === 0) {
    return <div className="px-1.5 text-v2-body text-[var(--v2-muted)]">Nothing readable as installed yet.</div>;
  }
  const errors = inventory?.errors ?? [];
  const attention = INVENTORY_KINDS.flatMap(k => itemsOf(inventory, k)).filter(x => hasError(x, errors) || (x.kind === "mcp" && x.item.health === "needs-auth"));
  const keys = rowKeys(attention);
  const claimed = new Set(attention.map(x => x.kind === "mcp" ? x.item.source : x.kind === "skills" ? x.item.path : x.item.installPath));
  const loose = errors.filter(e => !claimed.has(e.source));
  return (
    <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
      {(providers ?? []).map(p => <Item key={p.provider} name={p.label ?? p.provider} h={providerHealth(p)} />)}
      {counts.map(c => (
        <li key={c.kind}>
          <button type="button" onClick={() => onCategory(c.kind)} className="flex w-full items-center justify-between gap-2 px-1.5 py-[5px] text-left text-v2-base text-[var(--v2-text-2)] hover:text-[var(--v2-text)]">
            <span>{KIND_LABEL[c.kind]}</span><span className="text-v2-small text-[var(--v2-muted)]">{c.n}</span>
          </button>
        </li>
      ))}
      {attention.map((x, i) => <Item key={keys[i]} name={x.item.name} sub={attentionOf(x)} h={hasError(x, errors) ? "bad" : null} />)}
      {loose.map(e => <Item key={e.source} name={e.source.split("/").pop() || e.source} sub="unreadable" h="bad" />)}
    </ul>
  );
}
