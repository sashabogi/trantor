// The plans-and-balances read: machine-keyed, from the hub the shell is pinned to and no other,
// five-minute cadence, a real CLI re-fetch once the snapshot is stale (#v2-F).
import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { HubClient, BalancesReport } from "../../shared/api/client";
import { onAppFront } from "./appFront";
import { chipFrom, isStale, isZombie, sortRows, type BalanceRow } from "../../features/fleet/balanceChips";

const REFRESH_MS = 5 * 60 * 1000;
const REFETCH_AFTER_MS = 10 * 60 * 1000;
/** A failed read is retried on this cadence, so a hub restart clears from the bar in seconds
 * instead of sitting there as "hub unreachable" until the next five-minute read (#16827). */
export const RETRY_AFTER_FAILURE_MS = 15 * 1000;

let machineIdCache: string | undefined;
async function machineId(): Promise<string | undefined> {
  if (machineIdCache) return machineIdCache;
  try { machineIdCache = (await invoke<string>("machine_id")) || undefined; } catch { /* no id: the hub answers with its latest push */ }
  return machineIdCache;
}

/** The one balances read, keyed by this machine, so every provider list agrees (#14826). It asks
 * the client's own hub only: a 127.0.0.1 fallback put that hub's error in the bar (#16827). */
export async function readBalances(client: HubClient): Promise<BalancesReport> {
  return client.balances(await machineId());
}

export type PlansReport = Omit<BalancesReport, "entries"> & { entries: readonly BalanceRow[] };

/** The rows the bottom bar draws a chip for, in its order. */
export function visibleBalanceRows(report: PlansReport | null): BalanceRow[] {
  const rows = [...(report?.entries ?? [])];
  const ts = report?.ts ?? 0;
  return sortRows(rows.filter(e => !isZombie(e, ts) && !(e.provider === "agy" && e.reason === "not_installed")))
    .filter(e => chipFrom(e, { snapshotTs: ts }) != null);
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
  // Only the newest read may speak: a slow refusal from the hub before this one landed after the
  // new hub's answer and stood as "hub unreachable" for five minutes (#16514).
  const newest = useRef(0);
  const live = useRef(client);
  live.current = client;
  const pull = useCallback(async (): Promise<BalancesReport | null | "overtaken"> => {
    // A refetch begun on the hub before this one must not start a read of its own.
    if (client !== live.current || !client.baseUrl) return "overtaken";
    const mine = ++newest.current;
    try {
      const r = await readBalances(client);
      if (mine !== newest.current) return "overtaken";
      trace(balancesReadLine({ report: r })); setReport(r); setFailure(null);
      return r;
    } catch (e) {
      if (mine !== newest.current) return "overtaken";
      const message = e instanceof Error ? e.message : String(e);
      trace(balancesReadLine({ error: message })); setFailure(message);
      return null;
    }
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
    newest.current++;
    setFailure(null);
    // No address yet: the project's hub is still being looked up.
    if (!client.baseUrl) return;
    let alive = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (!alive) return;
      clearTimeout(retry);
      const r = await pull();
      if (!alive || r === "overtaken") return;
      if (!r) retry = setTimeout(() => void tick(), RETRY_AFTER_FAILURE_MS);
      else if (r.ts && Date.now() - r.ts > REFETCH_AFTER_MS) void refetch();
    };
    void tick();
    const t = setInterval(() => void tick(), REFRESH_MS);
    const stopFront = onAppFront(() => void tick());
    return () => { alive = false; clearInterval(t); clearTimeout(retry); stopFront(); };
  }, [client, pull, refetch]);

  return { report, failure, refreshError, spinning, refetch: () => void refetch() };
}
