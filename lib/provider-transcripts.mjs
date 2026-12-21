// Provider JSONL readers share the desktop sessions.rs message shapes. Tool evidence stays
// separate from prose: a reply naming a file cannot satisfy a handoff's read-first requirement.
import { decodeKimiWire } from "./kimi-wire.mjs";
import { readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { homedir } from "node:os";
import { isOpenCodeAgent } from "./orchestrator-opencode.mjs";
import { asString, asRecord } from "./decode.mjs";

function rows(body) {
  return String(body).split("\n").flatMap(line => {
    try { const row = asRecord(JSON.parse(line)); return row ? [row] : []; }
    catch { return []; }
  });
}
function textContent(content) {
  const text = asString(content);
  if (text !== null) return text.trim();
  if (!Array.isArray(content)) return "";
  return content.filter(p => ["text", "output_text", "input_text"].includes(p?.type))
    .map(p => asString(p.text) || "").join("\n").trim();
}
function argumentsOf(value) {
  if (asString(value) === null) return asRecord(value) || {};
  try { return asRecord(JSON.parse(value)) || {}; } catch { return {}; }
}

export function decodeProviderTranscript(body, { agent, transcriptPath = "", cwd = "", sessionId = "" }) {
  const parsed = rows(body);
  if (agent === "kimi" && (basename(transcriptPath) === "wire.jsonl" || parsed.some(row => row.type === "context.append_loop_event" || row.type === "profile.bind"))) {
    return decodeKimiWire(parsed, { transcriptPath, cwd, sessionId });
  }
  const openCode = isOpenCodeAgent(agent);
  const structured = agent === "codex" || openCode;
  if (!["codex", "kimi"].includes(agent) && !openCode) throw new Error(`Unsupported transcript provider: ${agent}`);
  const record = { id: agent === "kimi" ? basename(dirname(transcriptPath)) : "", agent, cwd,
    model: "", branch: "", messages: [], calls: [] };
  for (const row of parsed) {
    const payload = structured ? row.payload : row;
    if (openCode && row.type === "response_item" && (row.agent !== agent || row.session_id !== (sessionId || record.id))) continue;
    if (!asRecord(payload)) continue;
    if (structured && row.type === "session_meta") {
      if (openCode && (row.normalized !== 1 || payload.agent !== agent || payload.harness !== "opencode")) throw new Error("Invalid normalized provider transcript");
      record.model = payload.model || "";
      record.id = payload.id || payload.session_id || "";
      record.cwd = payload.cwd || record.cwd;
      record.branch = payload.git?.branch || "";
    }
    if (agent === "codex" && row.type === "turn_context") {
      record.cwd = payload.cwd || record.cwd;
      record.model = payload.model || record.model;
    }
    if (structured && row.type !== "response_item") continue;
    const timestamp = row.timestamp || payload.timestamp || "";
    if (["user", "assistant"].includes(payload.role) && payload.channel !== "analysis" && payload.phase !== "analysis") {
      const text = textContent(payload.content);
      if (text) record.messages.push({ role: payload.role, text, timestamp });
    }
    if (structured && ["function_call", "custom_tool_call"].includes(payload.type)) {
      record.calls.push({ name: payload.name, input: argumentsOf(payload.arguments ?? payload.input),
        raw: payload.input || "", cwd: record.cwd, timestamp });
    }
    if (agent === "kimi" && payload.role === "assistant") {
      for (const call of payload.tool_calls || []) {
        if (call.function) record.calls.push({ name: call.function.name, input: argumentsOf(call.function.arguments), cwd: record.cwd, timestamp });
      }
    }
  }
  if (agent === "kimi") record.branch = /(?:^|\/)worktrees\/[^/]+\/([^/]+)/.exec(cwd)?.[1] ? `seat/${basename(cwd)}` : "";
  return record;
}

export function readProviderTranscript(transcriptPath, options) {
  return decodeProviderTranscript(readFileSync(transcriptPath, "utf8"), { ...options, transcriptPath });
}

// Expansion, substitution and redirection make a statement unprovable, so that statement is skipped.
// Single quotes are literal in sh, so a $ inside a quoted grep pattern taints nothing (#17479).
const unprovable = token => !token.startsWith("'") && /[$`<>]/.test(token);

function shellReads(command) {
  if (asString(command) === null) return [];
  const tokens = command.match(/"[^"]*"|'[^']*'|[^\s;&|]+|[;\n&|]+/g) || [];
  // A heredoc body is data, not statements, and its lines would otherwise read as commands.
  if (tokens.some(token => !token.startsWith("'") && token.includes("<<"))) return [];
  const opened = [];
  let changedDirectory = false;
  let words = [], tainted = false;
  const flush = () => {
    const [executable, ...args] = words;
    const name = basename(executable || "");
    if (name === "cd" || name === "pushd" || name === "popd") changedDirectory = true;
    if (tainted) return;
    if (!["cat", "sed", "rg", "grep", "head", "tail"].includes(name)) return;
    // Listing filenames, editing, and directory-wide searches do not prove a named file was read.
    if (args.some(a => ["--help", "--version", "--files", "-l", "--files-with-matches", "--files-without-match", "-L", "-i", "--in-place"].includes(a))) return;
    let pattern = ["rg", "grep", "sed"].includes(name);
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (["-e", "--regexp", "--expression"].includes(arg)) { i++; pattern = false; continue; }
      if (["-f", "--file"].includes(arg)) return;
      if (["-n", "-c"].includes(arg) && ["head", "tail"].includes(name)) { i++; continue; }
      if (["-g", "--glob", "-t", "--type", "-A", "-B", "-C", "-m"].includes(arg)) { i++; continue; }
      if (arg.startsWith("-")) continue;
      if (pattern) { pattern = false; continue; }
      opened.push(arg);
    }
  };
  for (const token of tokens) {
    if (/^[;\n&|]+$/.test(token)) { flush(); words = []; tainted = false; }
    else { tainted ||= unprovable(token); words.push(token.replace(/^["']|["']$/g, "")); }
  }
  flush();
  return changedDirectory ? [] : opened;
}

// Read literal exec_command arguments from the JS tool wrapper without executing any code.
// Strings and comments are tokens, so quoted examples cannot impersonate a nested tool call.
function nestedCommands(source) {
  const tokens = String(source).match(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[A-Za-z_$][\w$]*|[^\s]/g) || [];
  const commands = [];
  for (let i = 0; i < tokens.length - 6; i++) {
    if (tokens.slice(i, i + 5).join(" ") !== "tools . exec_command ( {") continue;
    const input = {};
    for (let j = i + 5; j < tokens.length && tokens[j] !== "}"; j++) {
      const key = tokens[j].replace(/^["']|["']$/g, "");
      if (!["cmd", "workdir"].includes(key) || tokens[j + 1] !== ":") continue;
      const literal = tokens[j + 2];
      if (!literal || !["'", '"', "`"].includes(literal[0]) || literal.includes("${")) continue;
      try {
        input[key] = literal[0] === '"' ? JSON.parse(literal)
          : literal.slice(1, -1).replace(/\\([\\'"`nrt])/g, (_, ch) => ({ n: "\n", r: "\r", t: "\t" })[ch] || ch);
      } catch { continue; }
    }
    if (input.cmd) commands.push(input);
  }
  return commands;
}

function callReads(call) {
  const name = String(call.name || "").split(".").at(-1);
  if (["ReadFile", "Read", "read_file"].includes(name)) return [call.input.path || call.input.file_path].filter(Boolean);
  if (["exec_command", "shell_command", "Shell", "Bash"].includes(name)) return shellReads(call.input.cmd || call.input.command);
  if (name === "shell" && Array.isArray(call.input.command)) {
    const command = call.input.command;
    return shellReads(command.length === 3 && /^(?:-c|-lc)$/.test(command[1]) ? command[2] : command.join(" "));
  }
  return [];
}

export function providerRecapEvidence(body, { agent, paths, projectDir, claimedAt, sourceAfterMs = 0, sessionId = "" }) {
  const transcript = decodeProviderTranscript(body, { agent, cwd: projectDir, sessionId });
  const afterClaim = item => isOpenCodeAgent(agent)
    ? !!item.timestamp && Date.parse(item.timestamp) >= Math.max(claimedAt * 1000, sourceAfterMs)
    : !item.timestamp || Date.parse(item.timestamp) >= claimedAt * 1000;
  const absolute = (path, cwd) => path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : resolve(cwd, path);
  const opened = new Set();
  const calls = transcript.calls.filter(afterClaim).flatMap(call => String(call.name).split(".").at(-1) === "exec"
    ? nestedCommands(call.raw).map(input => ({ ...call, name: "exec_command", input })) : [call]);
  for (const call of calls) {
    const cwd = call.input.workdir || call.input.cwd || call.cwd || projectDir;
    for (const path of callReads(call)) opened.add(absolute(path, cwd));
  }
  return { replied: transcript.messages.some(m => m.role === "assistant" && afterClaim(m)),
    missed: paths.filter(path => !opened.has(absolute(path, projectDir))) };
}
