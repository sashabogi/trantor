import { Icon as UIIcon } from "../../ui/Icon";
import { useState } from "react";
import { Check, CircleX } from "lucide-react";
import { splitCommand } from "./splitCommand";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { Input, Textarea } from "../../ui/Input";
import { Select } from "../../ui/Select";
import type { ActionArgs, InstalledItem, InventoryState } from "./inventory";

export function ActionResult({ result }: { result: InventoryState["result"] }) {
  if (!result) return null;
  const Icon = result.ok ? Check : CircleX;
  return <p role={result.ok ? "status" : "alert"} className={`m-3 flex items-center gap-2 text-v2-body ${result.ok ? "text-[var(--v2-ok)]" : "text-[var(--v2-bad)]"}`}><UIIcon icon={Icon} size={16} aria-hidden />{result.message}</p>;
}

export function ItemActions({ x, inventory }: { x: InstalledItem; inventory: InventoryState }) {
  const [confirming, setConfirming] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [retry, setRetry] = useState(false);
  if (x.kind === "skills") return null;
  if (x.item.harness !== "claude") return x.kind === "mcp" ? <p className="text-v2-body text-[var(--v2-muted)]">To change this server, edit {x.item.source}.</p> : null;
  const needsLogin = x.kind === "mcp" && x.item.health === "needs-auth";
  const managed = x.kind === "mcp" && !["user", "project", "local"].includes(x.item.scope);
  const operation = x.kind === "plugins" ? x.item.enabled ? "disable" : "enable" : "remove";
  const label = operation === "disable" ? "Disable" : operation === "enable" ? "Enable" : "Remove";
  const run = async (login = false) => {
    const args: ActionArgs = login && x.kind === "mcp"
      ? { operation: "login", name: x.item.plugin ? `plugin:${x.item.plugin.split("@")[0]}:${x.item.name}` : x.item.name, harness: "claude" }
      : x.kind === "plugins" ? { operation, name: `${x.item.name}@${x.item.marketplace}` }
      : { operation, name: x.item.name, harness: "claude", scope: x.item.scope };
    if (login) setSigningIn(true);
    const ok = await inventory.action(x.kind === "plugins" ? "plugin" : "mcp", args);
    setSigningIn(false);
    setRetry(!ok);
    if (ok) setConfirming(false);
  };
  const disabled = inventory.busy ? "Applying the action…" : x.kind === "plugins" && !x.item.marketplace ? "This plugin has no marketplace identifier" : undefined;
  return <div className="flex flex-col items-start gap-3">
    {needsLogin && <Button variant="primary" busy={signingIn} disabledReason={!signingIn && inventory.busy ? "Applying the action…" : undefined} busyLabel="Waiting for sign-in…" onClick={() => void run(true)}>{retry ? "Retry sign-in" : "Sign in"}</Button>}
    {managed ? <p className="m-0 text-v2-body text-[var(--v2-muted)]">Manage this server through its plugin in Plugins.</p> : <>
      {x.kind === "mcp" && <p className="m-0 text-v2-body text-[var(--v2-muted)]">Enable or disable this server in your agent’s MCP settings. Removing it here deletes its saved configuration.</p>}
      <div className={operation === "remove" ? "w-full border-t border-[var(--v2-edge)] pt-3" : "flex items-center gap-2"}>
        <Button variant={operation === "remove" ? "danger" : "quiet"} disabledReason={disabled}
          onClick={() => operation === "remove" ? setConfirming(true) : void run()}>{label}</Button>
        {retry && !needsLogin && operation !== "remove" && <Button disabledReason={disabled} onClick={() => void run()}>Retry</Button>}
      </div>
    </>}
    {confirming && <Dialog title={`Remove ${x.item.name}?`} destructive size="small" onClose={() => { if (!inventory.busy) setConfirming(false); }}
      description={`This deletes the ${x.item.scope} MCP server configuration. To restore it, add the server again.`}
      footer={<><Button data-dialog-cancel disabledReason={disabled} onClick={() => setConfirming(false)}>Cancel</Button><Button variant="danger-confirm" busy={inventory.busy} busyLabel="Removing…" onClick={() => void run()}>Remove MCP server</Button></>}>
      {retry ? <><ActionResult result={inventory.result} /><p className="text-v2-body">Check the error, then try Remove MCP server again.</p></> : <p className="m-0 text-v2-body">Other servers are unchanged.</p>}
    </Dialog>}
  </div>;
}

export function AddMcp({ inventory, secondary = false }: { inventory: InventoryState; secondary?: boolean }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [scope, setScope] = useState("user");
  const [mode, setMode] = useState("command");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [commandError, setCommandError] = useState("");
  const [url, setUrl] = useState("");
  const [urlError, setUrlError] = useState("");
  const [transport, setTransport] = useState("http");
  const [failed, setFailed] = useState(false);
  const missing = !name.trim() || !(mode === "command" ? command.trim() : url.trim());
  const noProject = scope !== "user" && !inventory.data?.project;
  const submit = async () => {
    let words: string[] = [];
    setCommandError(""); setUrlError("");
    if (mode === "command") {
      try { words = splitCommand(command); }
      catch (error) { setCommandError(error instanceof Error ? error.message : "Invalid command"); return; }
      if (!words[0]) { setCommandError("Enter a command to run."); return; }
    } else {
      try { const parsed = new URL(url.trim()); if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("protocol"); }
      catch { setUrlError("Enter an HTTP or HTTPS server URL."); return; }
    }
    const added = await inventory.action("mcp", { operation: "add", name: name.trim(), harness: "claude", scope,
      ...(mode === "command" ? { command: [...words, ...args.split("\n").filter(line => line.length > 0)] } : { url: url.trim(), transport }) });
    setFailed(!added);
    if (added) { setOpen(false); setName(""); setCommand(""); setArgs(""); setUrl(""); }
  };
  return <>
    <Button variant={secondary ? "secondary" : "primary"} disabledReason={inventory.busy ? "Applying the action…" : undefined} onClick={() => { setFailed(false); setOpen(true); }}>Add MCP server</Button>
    {open && <Dialog title="Add a Claude Code MCP server" onClose={() => { if (!inventory.busy) setOpen(false); }}>
      <form aria-label="Add MCP server" noValidate className="flex flex-col gap-3 text-v2-body" onSubmit={e => { e.preventDefault(); if (!missing && !noProject && !inventory.busy) void submit(); }}>
        <Input label="Name" required value={name} onChange={e => setName(e.target.value)} />
        <Select label="Scope" value={scope} onChange={e => setScope(e.target.value)}>
          <option value="user">User — all projects</option><option value="project">Project — shared configuration</option><option value="local">Local — this project only</option>
        </Select>
        <Select label="Connection" value={mode} onChange={e => { setMode(e.target.value); setCommandError(""); setUrlError(""); }}><option value="command">Command</option><option value="url">URL</option></Select>
        {mode === "command" ? <>
          <Input label="Command" required value={command} error={commandError} placeholder='npx server or node "my file.js"' onChange={e => setCommand(e.target.value)} />
          <Textarea label="Arguments (one per line)" optional value={args} onChange={e => setArgs(e.target.value)} />
        </> : <>
          <Input label="URL" required type="url" value={url} error={urlError} placeholder="https://example.com/mcp" onChange={e => setUrl(e.target.value)} />
          <Select label="Transport" value={transport} onChange={e => setTransport(e.target.value)}><option value="http">HTTP</option><option value="sse">SSE</option></Select>
        </>}
        {(commandError || urlError) && <p role="alert" className="m-0 text-[var(--v2-bad)]">{mode === "command" ? commandError : urlError}</p>}
        {failed && <ActionResult result={inventory.result} />}
        <div className="flex flex-wrap justify-end gap-2 border-t border-[var(--v2-edge)] pt-3">
          <Button disabledReason={inventory.busy ? "Adding server…" : undefined} onClick={() => setOpen(false)}>Cancel</Button>
          <Button type="submit" variant="primary" busy={inventory.busy} busyLabel="Adding server…" disabledReason={noProject ? "Select a local project for this scope" : missing ? "Enter a name and connection" : undefined}>{failed ? "Retry" : "Add server"}</Button>
        </div>
      </form>
    </Dialog>}
  </>;
}
