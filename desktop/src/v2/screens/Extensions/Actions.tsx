import { useState } from "react";
import { Button } from "../..";
import { useEscape } from "../../ui/useEscape";
import { Select } from "../../ui/Select";
import type { ActionArgs, InstalledItem, InventoryState } from "./inventory";

export function ActionResult({ result }: { result: InventoryState["result"] }) {
  return result ? <p role={result.ok ? "status" : "alert"} className="m-3 text-v2-body text-[var(--v2-text-2)]">{result.message}</p> : null;
}

export function ItemActions({ x, inventory }: { x: InstalledItem; inventory: InventoryState }) {
  const [confirming, setConfirming] = useState(false);
  useEscape(() => setConfirming(false), confirming && !inventory.busy);
  if (x.kind === "skills") return null;
  if (x.item.harness !== "claude") return x.kind === "mcp" ? <p className="text-v2-body text-[var(--v2-muted)]">To change this server, edit {x.item.source}.</p> : null;
  if (x.kind === "mcp" && !["user", "project", "local"].includes(x.item.scope)) return <p className="text-v2-body text-[var(--v2-muted)]">Manage this server through its plugin.</p>;
  const operation = x.kind === "plugins" ? x.item.enabled ? "disable" : "enable" : "remove";
  const label = operation === "disable" ? "Disable" : operation === "enable" ? "Enable" : "Remove";
  const run = async () => {
    const args: ActionArgs = x.kind === "plugins"
      ? { operation, name: `${x.item.name}@${x.item.marketplace}` }
      : { operation, name: x.item.name, harness: "claude", scope: x.item.scope };
    await inventory.action(x.kind === "plugins" ? "plugin" : "mcp", args);
    setConfirming(false);
  };
  const disabled = inventory.busy ? "Applying the action..." : x.kind === "plugins" && !x.item.marketplace ? "This plugin has no marketplace identifier" : undefined;
  return (
    <div>
      {confirming ? (
        <div role="group" aria-label={`Confirm ${operation}`} className="flex flex-wrap items-center gap-2 text-v2-body">
          <span>{label} {x.item.name}?</span>
          <Button variant="danger" disabledReason={disabled} onClick={() => void run()}>Confirm {operation}</Button>
          <Button disabledReason={inventory.busy ? "Applying the action..." : undefined} onClick={() => setConfirming(false)}>Cancel</Button>
        </div>
      ) : <Button disabledReason={disabled} onClick={() => operation === "enable" ? void run() : setConfirming(true)}>{label}</Button>}
    </div>
  );
}

const fieldClass = "rounded-md border border-[var(--v2-edge)] bg-[var(--v2-panel)] p-2 text-v2-base text-[var(--v2-text)]";

export function AddMcp({ inventory }: { inventory: InventoryState }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [scope, setScope] = useState("user");
  const [mode, setMode] = useState("command");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [url, setUrl] = useState("");
  const [transport, setTransport] = useState("http");
  const missing = !name.trim() || !(mode === "command" ? command.trim() : url.trim());
  const noProject = scope !== "user" && !inventory.data?.project;
  const submit = async () => {
    const added = await inventory.action("mcp", { operation: "add", name: name.trim(), harness: "claude", scope,
      ...(mode === "command" ? { command: [command.trim(), ...args.split("\n").filter(line => line.length > 0)] } : { url: url.trim(), transport }) });
    if (added) { setOpen(false); setName(""); setCommand(""); setArgs(""); setUrl(""); }
  };
  if (!open) return <div className="m-3"><Button disabledReason={inventory.busy ? "Applying the action..." : undefined} onClick={() => setOpen(true)}>Add MCP server</Button></div>;
  return (
    <form aria-label="Add MCP server" className="m-3 flex flex-col gap-2 text-v2-body" onSubmit={e => { e.preventDefault(); if (!missing && !noProject && !inventory.busy) void submit(); }}>
      <strong>Add a Claude Code MCP server</strong>
      <label className="flex flex-col gap-1">Name<input className={fieldClass} required value={name} onChange={e => setName(e.target.value)} /></label>
      <label className="flex flex-col gap-1">Scope<Select value={scope} onChange={e => setScope(e.target.value)}>
        <option value="user">User — all projects</option><option value="project">Project — shared configuration</option><option value="local">Local — this project only</option>
      </Select></label>
      <label className="flex flex-col gap-1">Connection<Select value={mode} onChange={e => setMode(e.target.value)}><option value="command">Command</option><option value="url">URL</option></Select></label>
      {mode === "command" ? <>
        <label className="flex flex-col gap-1">Command<input className={fieldClass} required value={command} placeholder="npx or an executable path" onChange={e => setCommand(e.target.value)} /></label>
        <label className="flex flex-col gap-1">Arguments (one per line)<textarea className={fieldClass} value={args} onChange={e => setArgs(e.target.value)} /></label>
      </> : <>
        <label className="flex flex-col gap-1">URL<input className={fieldClass} required type="url" value={url} placeholder="https://example.com/mcp" onChange={e => setUrl(e.target.value)} /></label>
        <label className="flex flex-col gap-1">Transport<Select value={transport} onChange={e => setTransport(e.target.value)}><option value="http">HTTP</option><option value="sse">SSE</option></Select></label>
      </>}
      <div className="flex gap-2">
        <Button type="submit" variant="primary" disabledReason={inventory.busy ? "Adding server..." : noProject ? "Select a local project for this scope" : missing ? "Enter a name and connection" : undefined}>Add server</Button>
        <Button disabledReason={inventory.busy ? "Adding server..." : undefined} onClick={() => setOpen(false)}>Cancel</Button>
      </div>
    </form>
  );
}
