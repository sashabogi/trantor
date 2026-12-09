// The plans-and-balances read, the same contract as classic BalanceStrip: machine-keyed, local
// hub as fallback, five-minute cadence, a real CLI re-fetch once the snapshot is stale (#v2-F).
import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { HubClient, type BalancesReport } from "../../shared/api/client";
import { chipFrom, isStale, isZombie, sortRows, type BalanceRow } from "../../features/fleet/balanceChips";
import { LOCAL_HUB } from "./useShellData";

const REFRESH_MS = 5 * 60 * 1000;
const REFETCH_AFTER_MS = 10 * 60 * 1000;

let machineIdCache: string | undefined;
async function machineId(): Promise<string | undefined> {
  if (machineIdCache) return machineIdCache;
  try { machineIdCache = (await invoke<string>("machine_id")) || undefined; } catch { /* no id: the hub answers with its latest push */ }
  return machineIdCache;
}

/** The one balances read: keyed by this machine, local hub as fallback. Every surface that lists
 * providers goes through it, so Extensions and the bottom bar can never show different sets (#14826). */
export async function readBalances(client: HubClient): Promise<BalancesReport> {
  const machine = await machineId();
  const isLocal = client.baseUrl.includes("127.0.0.1") || client.baseUrl.includes("localhost");
  return isLocal ? client.balances(machine) : client.balances(machine).catch(() => new HubClient(LOCAL_HUB).balances(machine));
}

/** The rows the bottom bar draws a chip for, in its order. */
export function visibleBalanceRows(report: BalancesReport | null): BalanceRow[] {
  // SAFETY: /balances entries carry provider fields the narrow BalanceEntry type omits; classic decodes the same way.
  const rows = (report?.entries ?? []) as BalanceRow[];
  const ts = report?.ts ?? 0;
  return sortRows(rows.filter(e => !isZombie(e, ts))).filter(e => chipFrom(e, { snapshotTs: ts }) != null);
}

/** The app-trace.log line for one balances read (#14055). The Rust `balances refresh:` line only
 * fires when the CLI refetch runs, and that waits for a snapshot over 10 minutes old, so with the
 * remotehost hub pushing fresh numbers the log said nothing at all. Every read now leaves one line:
 * its result, the snapshot age, and whether the bar is dimming for staleness. */
export function balancesReadLine(result: { report: BalancesReport } | { error: string }, now = Date.now()): string {
  if ("error" in result) {
    const first = result.error.trim().split("\n")[0] ?? "";
    return `balances refresh: read error: ${first.length > 200 ? `${first.slice(0, 199)}…` : first}`;
  }
  const { ts, entries } = result.report;
  if (!ts) return `balances refresh: read ok age=unknown entries=${entries?.length ?? 0}`;
  const mins = Math.max(0, Math.round((now - ts) / 60_000));
  return `balances refresh: read ${isStale(ts, now) ? "stale" : "ok"} age=${mins}m entries=${entries?.length ?? 0}`;
}

function trace(line: string) {
  // Fire-and-forget: a trace that cannot be written must never break the read it describes.
  invoke("app_log", { line }).catch(() => {});
}

export type BalancesState = { report: BalancesReport | null; failure: string | null; refreshError: string | null; spinning: boolean; refetch: () => void };

export function useBalances(client: HubClient): BalancesState {
  const [report, setReport] = useState<BalancesReport | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  // #14055 — the refresh command's failure is evidence: kept here and shown beside the chips,
  // never swallowed, so a dim strip always says which of stale-or-failed it is.
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [spinning, setSpinning] = useState(false);
  const pull = useCallback(async () => {
    return readBalances(client)
      .then(r => { trace(balancesReadLine({ report: r })); setReport(r); setFailure(null); return r; })
      .catch((error: Error) => { trace(balancesReadLine({ error: error.message })); setFailure(error.message); return null; });
  }, [client]);

  const busy = useRef(false);
  const refetch = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    setSpinning(true);
    setRefreshError(null);
    try { await invoke("balances_refresh"); } catch (e) { setRefreshError(e instanceof Error ? e.message : String(e)); }
    await pull();
    setSpinning(false);
    busy.current = false;
  }, [pull]);

  useEffect(() => {
    let alive = true;
    const tick = async () => {
      if (!alive) return;
      const r = await pull();
      if (alive && r && r.ts && Date.now() - r.ts > REFETCH_AFTER_MS) void refetch();
    };
    void tick();
    const t = setInterval(() => void tick(), REFRESH_MS);
    const onFocus = () => void tick();
    window.addEventListener("focus", onFocus);
    return () => { alive = false; clearInterval(t); window.removeEventListener("focus", onFocus); };
  }, [pull, refetch]);

  return { report, failure, refreshError, spinning, refetch: () => void refetch() };
}
