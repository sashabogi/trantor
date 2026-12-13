// What `trantor extensions --json` (schema 1) reports, read through the extensions_inventory command (#14826).
// Only the inventory fields shown by the screen are typed here.
import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  isTrantorCliCompatibilityMessage,
  reportIfTrantorCliCompatibilityError,
  reportTrantorCliCompatibilityFailure,
  useOnTrantorCliCompatible,
} from "../../../shared/api/trantorCliCompatibility";

export type Health = "ok" | "failed" | "needs-auth" | "unknown";

export const HEALTH_LABEL = { ok: "OK", failed: "Failed", "needs-auth": "Needs sign-in", unknown: "Not checked" } satisfies Record<Health, string>;

export type Harness = { id: string; label: string; installed: boolean; version: string | null };

export type McpServer = {
  id: string; name: string; harness: string; scope: string; plugin: string | null;
  transport: string; command: string | null; args: string[]; url: string | null;
  envKeys: string[]; enabled: boolean; health: Health; source: string;
};

export type Skill = {
  id: string; name: string; harness: string; scope: string; plugin: string | null;
  description: string; path: string; linkedFrom: string | null;
};

export type Plugin = {
  id: string; name: string; marketplace: string; harness: string; version: string | null;
  enabled: boolean; scope: string; description: string; installPath: string;
  installedAt: string | null; lastUpdated: string | null;
  provides: { skills: number; commands: number; agents: number; hooks: boolean; mcp: number };
};

export type InventoryError = { source: string; message: string };

export type Inventory = {
  schema: 1; machine: string; readAt: number; project: string | null;
  harnesses: Harness[]; mcp: McpServer[]; skills: Skill[]; plugins: Plugin[]; errors: InventoryError[];
};

/** The typed reasons extensions_inventory rejects with (desktop/src-tauri/src/extensions.rs). */
export type InventoryFailure =
  | { kind: "cli-too-old"; installed: string | null; needs: string }
  | { kind: "timeout"; seconds: number }
  | { kind: "failed"; message: string };

export type InventoryKind = "mcp" | "skills" | "plugins";
export type InstalledItem =
  | { kind: "mcp"; item: McpServer }
  | { kind: "skills"; item: Skill }
  | { kind: "plugins"; item: Plugin };

export type ActionArgs = {
  operation: "enable" | "disable" | "install" | "add" | "remove" | "login"; name: string;
  harness?: string; scope?: string; command?: string[]; url?: string; transport?: string;
};

export type InventoryState = {
  data: Inventory | null; failure: InventoryFailure | null; loading: boolean; checking: boolean;
  checkHealth: () => void;
  busy: boolean; result: { ok: boolean; message: string } | null;
  action: (kind: "plugin" | "mcp", args: ActionArgs) => Promise<boolean>;
};

/** One sentence per failure, in the operator's words. */
export function failureLine(f: InventoryFailure): string {
  if (f.kind === "cli-too-old") {
    return `Update the Trantor CLI to read installed extensions. This needs ${f.needs} or newer${f.installed ? `; ${f.installed} is installed` : ""}.`;
  }
  if (f.kind === "timeout") return `Reading what is installed took longer than ${f.seconds} seconds and was stopped.`;
  return `Installed extensions could not be read: ${f.message}`;
}

export function useInventory(project: string): InventoryState {
  const [data, setData] = useState<Inventory | null>(null);
  const [failure, setFailure] = useState<InventoryFailure | null>(null);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const alive = useRef(true);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<InventoryState["result"]>(null);
  const read = useCallback(async (health: boolean) => {
    try {
      const inv = await invoke<Inventory>("extensions_inventory", { project: project || null, health });
      if (!alive.current) return;
      setData(inv); setFailure(null);
    } catch (e) {
      // SAFETY: extensions_inventory rejects with a serialized ExtensionsError, which always carries `kind`; anything else is a plain message.
      const nextFailure = e instanceof Object && "kind" in e ? (e as InventoryFailure) : { kind: "failed" as const, message: String(e) };
      if (nextFailure.kind === "cli-too-old") {
        reportTrantorCliCompatibilityFailure();
      } else if (nextFailure.kind === "failed") {
        reportIfTrantorCliCompatibilityError(nextFailure.message);
      }
      if (!alive.current) return;
      setFailure(nextFailure);
    }
  }, [project]);
  useEffect(() => {
    alive.current = true;
    setLoading(true);
    void read(false).finally(() => { if (alive.current) setLoading(false); });
    return () => { alive.current = false; };
  }, [read]);
  const hasCompatFailure = failure?.kind === "cli-too-old"
    || (failure?.kind === "failed" && isTrantorCliCompatibilityMessage(failure.message));
  const hasCompatResult = Boolean(result && !result.ok && isTrantorCliCompatibilityMessage(result.message));
  useOnTrantorCliCompatible(hasCompatFailure || hasCompatResult, () => {
    if (hasCompatResult) setResult(null);
    if (hasCompatFailure) {
      setFailure(null);
      return read(false);
    }
  });
  const checkHealth = useCallback(() => {
    setChecking(true);
    void read(true).finally(() => { if (alive.current) setChecking(false); });
  }, [read]);
  const action = useCallback(async (kind: "plugin" | "mcp", args: ActionArgs) => {
    setBusy(true); setResult(null);
    try {
      const updated = await invoke<McpServer>("extensions_action", { kind, args: { ...args, project: project || null } });
      if (args.operation === "login") {
        if (alive.current) {
          setData(current => current ? { ...current, mcp: current.mcp.map(row => row.id === updated.id ? updated : row) } : current);
          setResult({ ok: updated.health === "ok", message: `${updated.name}: ${HEALTH_LABEL[updated.health]}.` });
        }
        return true;
      }
      const verb = { enable: "Enabled", disable: "Disabled", install: "Installed", add: "Added", remove: "Removed" }[args.operation];
      if (alive.current) setResult({ ok: true, message: `${verb} ${args.name}.` });
      await read(false);
      return true;
    } catch (e) {
      const message = e instanceof Object && "message" in e ? String(e.message)
        : e instanceof Object && "kind" in e && e.kind === "timeout" ? "The action timed out. Refresh the inventory to check its state." : String(e);
      if (e instanceof Object && "kind" in e && e.kind === "cli-too-old") {
        reportTrantorCliCompatibilityFailure();
      } else {
        reportIfTrantorCliCompatibilityError(message);
      }
      if (alive.current) setResult({ ok: false, message });
      if (args.operation !== "login") await read(false);
      return false;
    } finally { if (alive.current) setBusy(false); }
  }, [project, read]);
  return { data, failure, loading, checking, checkHealth, busy, result, action };
}

export function itemsOf(inv: Inventory | null, kind: InventoryKind): InstalledItem[] {
  if (!inv) return [];
  if (kind === "mcp") return inv.mcp.map(item => ({ kind, item }));
  if (kind === "skills") return inv.skills.map(item => ({ kind, item }));
  return inv.plugins.map(item => ({ kind, item }));
}

/** A row's React key and selection identity: kind plus id, so an MCP server and a plugin that share an id stay apart (#14826). */
export function itemKey(x: InstalledItem): string {
  return `${x.kind}:${x.item.id}`;
}

/** Keys for one list, unique even when the CLI repeats an id (older CLIs did, #14825): repeats get a #n suffix. */
export function rowKeys(items: InstalledItem[]): string[] {
  const seen = new Map<string, number>();
  return items.map(x => {
    const k = itemKey(x);
    const n = seen.get(k) ?? 0;
    seen.set(k, n + 1);
    return n === 0 ? k : `${k}#${n}`;
  });
}

/** The plugin an MCP server or skill comes from, without its marketplace: "engineering@knowledge-work" reads "engineering". */
export function sourcePlugin(x: InstalledItem): string | null {
  if (x.kind === "plugins" || !x.item.plugin) return null;
  return x.item.plugin.split("@")[0] || x.item.plugin;
}

export function isEnabled(x: InstalledItem): boolean {
  return x.kind === "skills" ? true : x.item.enabled;
}

/** An error dot: a failed health check, or a parse error naming this row's source file. */
export function hasError(x: InstalledItem, errors: InventoryError[]): boolean {
  if (x.kind === "mcp" && x.item.health === "failed") return true;
  const file = x.kind === "mcp" ? x.item.source : x.kind === "skills" ? x.item.path : x.item.installPath;
  return errors.some(e => e.source === file);
}
