import { machineSshArgs } from "../../lib/machine-ssh-config.mjs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { SSH_ROUTE } from "../../lib/machines.mjs";
import { redactKeys } from "../../lib/redact.mjs";
import { parseDenyList } from "../leak-guard.mjs";

const SSH_TIMEOUT_MS = 15_000;
const SSH_BASE_ARGS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"];
const REMOTE_HASH_SCRIPT =
  'f="$HOME/.agent-bus/leak-deny.txt"; ' +
  'if [ -d "$f" ]; then exit 1; fi; ' +
  'if [ ! -f "$f" ]; then echo MISSING; exit 0; fi; ' +
  'if command -v sha256sum >/dev/null 2>&1; then h=$(sha256sum < "$f") || exit 1; ' +
  'elif command -v shasum >/dev/null 2>&1; then h=$(shasum -a 256 < "$f") || exit 1; ' +
  'elif command -v openssl >/dev/null 2>&1; then h=$(openssl dgst -sha256 -r < "$f") || exit 1; ' +
  'else exit 127; fi; ' +
  'echo "HASH:${h%% *}"';
const REMOTE_WRITE_SCRIPT =
  'umask 077; d="$HOME/.agent-bus"; mkdir -p "$d" || exit 1; ' +
  'if [ -d "$d/leak-deny.txt" ]; then exit 1; fi; ' +
  'tmp=$(mktemp "$d/.leak-deny.XXXXXX") || exit 1; ' +
  'if cat > "$tmp" && chmod 600 "$tmp" && mv -f "$tmp" "$d/leak-deny.txt"; then :; else rm -f "$tmp"; exit 1; fi';

export const REMOTE_HASH_CMD = `sh -c '${REMOTE_HASH_SCRIPT}'`;
export const REMOTE_WRITE_CMD = `sh -c '${REMOTE_WRITE_SCRIPT}'`;

export function localLeakDenyPath(ctx) {
  const env = ctx?.env ?? process.env;
  if (env.TRANTOR_LEAK_DENY) return env.TRANTOR_LEAK_DENY;
  const home = ctx?.home || env.HOME || (env === process.env ? homedir() : "");
  return home ? join(home, ".agent-bus", "leak-deny.txt") : "";
}

function defaultExecSsh(route, remoteCmd, { input, env } = {}) {
  const options = {
    encoding: "utf8",
    timeout: SSH_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
    env: env ?? process.env,
    stdio: input === undefined ? ["ignore", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
  };
  if (input !== undefined) options.input = input;
  return spawnSync("ssh", [...machineSshArgs(route, SSH_BASE_ARGS, { env: options.env }), route, remoteCmd], options);
}

function parseRemoteHash(stdout) {
  const lines = String(stdout || "").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const last = lines.at(-1) || "";
  if (last === "MISSING") return { ok: true, hash: "" };
  const match = /^HASH:([0-9a-f]{64})$/i.exec(last);
  if (match) return { ok: true, hash: match[1].toLowerCase() };
  return { ok: false, reason: "unexpected remote hash response" };
}

function shortError(result, fallback) {
  const statusFallback = result?.signal
    ? `ssh killed by ${result.signal}`
    : (result?.status != null ? `ssh exited ${result.status}` : fallback);
  const raw = result?.error
    ? (result.error.code === "ETIMEDOUT" ? "ssh timed out" : result.error.message)
    : (String(result?.stderr || "").split(/\r?\n/).map(line => line.trim()).filter(Boolean).at(-1) || statusFallback);
  return redactKeys(String(raw || fallback).replace(/\s+/g, " ").trim()).slice(0, 120);
}

function matchesDenyContent(text, content) {
  const rawText = content.toString("utf8");
  const lower = text.toLowerCase();
  for (const raw of rawText.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (lower.includes(line.toLowerCase())) return true;
  }
  for (const entry of parseDenyList(rawText)) {
    if (entry.invalid) continue;
    entry.regex.lastIndex = 0;
    if (entry.regex.test(text)) return true;
  }
  return false;
}

export function syncLeakDeny(route, {
  ctx,
  machine = "",
  localPath = localLeakDenyPath(ctx),
  execSsh = defaultExecSsh,
  warn = console.error,
} = {}) {
  if (ctx?.dry) return { status: "skipped", reason: "dry" };
  const label = machine || route || "remote machine";
  const failOpen = (reason) => {
    warn(`warning: could not sync ~/.agent-bus/leak-deny.txt to ${label} (${reason}); continuing`);
    return { status: "failed", reason };
  };
  if (!localPath) return { status: "skipped", reason: "missing" };
  let content;
  try {
    if (!statSync(localPath).isFile()) return failOpen("local leak-deny.txt is not a regular file");
    content = readFileSync(localPath);
  } catch (error) {
    if (error?.code === "ENOENT") return { status: "skipped", reason: "missing" };
    return failOpen(redactKeys(String(error?.message || "could not read local file").replace(/\s+/g, " ").trim()).slice(0, 120));
  }
  if (!route || !SSH_ROUTE.test(route)) return failOpen("invalid SSH destination");
  const env = ctx?.env ?? process.env;
  const localHash = createHash("sha256").update(content).digest("hex");
  const safeReason = (res, fallback) => {
    const text = shortError(res, fallback);
    return matchesDenyContent(text, content) ? fallback : text;
  };

  let probe;
  try {
    probe = execSsh(route, REMOTE_HASH_CMD, { env });
  } catch (error) {
    return failOpen(safeReason({ error }, "ssh failed"));
  }
  if (!probe || probe.error || probe.status !== 0) {
    const fallback = probe?.signal ? `ssh killed by ${probe.signal}` : `ssh exited ${probe?.status ?? 1}`;
    return failOpen(safeReason(probe, fallback));
  }
  const parsed = parseRemoteHash(probe.stdout);
  if (!parsed.ok) return failOpen(parsed.reason);
  if (parsed.hash === localHash) return { status: "skipped", reason: "identical" };

  let written;
  try {
    written = execSsh(route, REMOTE_WRITE_CMD, { input: content, env });
  } catch (error) {
    return failOpen(safeReason({ error }, "ssh failed"));
  }
  if (!written || written.error || written.status !== 0) {
    const fallback = written?.signal ? `ssh killed by ${written.signal}` : `ssh exited ${written?.status ?? 1}`;
    return failOpen(safeReason(written, fallback));
  }
  return { status: "copied" };
}
