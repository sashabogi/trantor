import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { asRecord, asString } from "./decode.mjs";
import { sqliteRows } from "./turn-usage.mjs";
import { resolveSecrets } from "./secrets.mjs";
import { resolveKeys } from "./provider-keys.mjs";
import { readOpencodeUserConfig } from "./seat-compaction.mjs";

const providers = { glm: "zai-coding-plan", deepseek: "deepseek" };
export const isOpenCodeAgent = agent => Object.hasOwn(providers, agent);
export const openCodeProvider = agent => providers[agent] || "";
const canonical = path => realpathSync(path);
const quote = value => `'${String(value).replaceAll("'", "''")}'`;
const sessionId = value => /^ses_[A-Za-z0-9]+$/.test(value);
const bus = ctx => ctx.env?.AGENT_BUS_DIR || ctx.env?.RELAY_DATA_DIR || join(ctx.home || homedir(), ".agent-bus");
export const openCodeDatabase = ctx => join(ctx.env?.XDG_DATA_HOME || join(ctx.home || homedir(), ".local/share"), "opencode/opencode.db");

export function openCodeTranscriptPath(ctx, id) {
  if (!sessionId(id)) throw new Error("Invalid OpenCode session id");
  return join(bus(ctx), "orchestrator-transcripts", `${id}.jsonl`);
}

export function openCodeModel(agent, model, ctx) {
  const configured = model ? "" : readOpencodeUserConfig(ctx.env, ctx.home)?.model;
  const selected = model || asString(configured) || "";
  const provider = openCodeProvider(agent);
  if (!provider || !selected.startsWith(`${provider}/`) || selected.length <= provider.length + 1) {
    throw new Error(`Choose --model ${provider || agent}/<model> for ${agent}; refusing an unrelated OpenCode default`);
  }
  return selected;
}

export function openCodeEnvironment(ctx, identity) {
  const home = ctx.home || homedir();
  const env = resolveKeys(ctx.env, [join(home, ".token-scrooge/.env"), join(home, ".agent-bus/.env")],
    resolveSecrets({ ...ctx.env, HOME: home, AGENT_BUS_DIR: bus(ctx) }));
  // Seat overlays must not replace the operator profile or pin the relay to a crew identity.
  for (const key of ["OPENCODE_CONFIG_CONTENT", "OPENCODE_CONFIG_DIR", "OPENCODE_DISABLE_CLAUDE_CODE_SKILLS", "OPENCODE_DISABLE_EXTERNAL_SKILLS"]) delete env[key];
  const config = readOpencodeUserConfig(env, home) || {};
  const relay = config.mcp?.relay;
  if (!relay || relay.type !== "local" || !Array.isArray(relay.command)) throw new Error("Configure a local OpenCode relay MCP server before switching");
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ permission: { "*": ctx.permissions === "bypass" ? "allow" : "ask", ...config.permission }, mcp: { relay: { ...relay, enabled: true,
    environment: { ...relay.environment, ...identity } } } });
  return { ...env, ...identity };
}

export function openCodeHasLogin(agent, ctx) {
  const home = ctx.home || homedir();
  const env = resolveKeys(ctx.env, [join(home, ".token-scrooge/.env"), join(home, ".agent-bus/.env")],
    resolveSecrets({ ...ctx.env, HOME: home, AGENT_BUS_DIR: bus(ctx) }));
  const names = agent === "glm" ? ["ZAI_API_KEY", "GLM_API_KEY"] : ["DEEPSEEK_API_KEY"];
  if (names.some(name => !!env[name])) return true;
  const key = asString(readOpencodeUserConfig(env, home)?.provider?.[openCodeProvider(agent)]?.options?.apiKey);
  if (key) {
    const variable = /^\{env:([A-Z0-9_]+)\}$/.exec(key);
    if (variable ? !!env[variable[1]] : !key.startsWith("{")) return true;
  }
  try {
    const auth = JSON.parse(readFileSync(join(dirname(openCodeDatabase(ctx)), "auth.json"), "utf8"))[openCodeProvider(agent)];
    return auth?.type === "api" && !!asString(auth.key);
  } catch { return false; }
}

// Hex keeps JSON strings containing pipes/newlines intact through the sqlite CLI fallback.
function query(ctx, sql) {
  const rows = sqliteRows(openCodeDatabase(ctx), sql);
  if (!rows) throw new Error("Cannot read the OpenCode session store");
  return rows.map(([hex]) => JSON.parse(Buffer.from(String(hex), "hex").toString("utf8")));
}

export function openCodeSessions(ctx) {
  if (!existsSync(openCodeDatabase(ctx))) return [];
  return query(ctx, "SELECT hex(json_object('id',id,'cwd',directory,'created',time_created)) AS c0 FROM session WHERE parent_id IS NULL;")
    .filter(row => sessionId(row.id) && asString(row.cwd) && existsSync(row.cwd) && canonical(row.cwd) === canonical(ctx.dir));
}

export function findOpenCodeSession(ctx, { id = "", since = Infinity, excluded = [] } = {}) {
  const matches = openCodeSessions(ctx).filter(row => id ? row.id === id : row.created >= since && !excluded.includes(row.id));
  return matches.length === 1 ? matches[0] : null;
}

export function openCodeSnapshot(ctx, id) {
  if (!sessionId(id)) throw new Error("Invalid OpenCode session id");
  return query(ctx, `SELECT hex(json_object('id',p.id,'messageId',m.id,'created',p.time_created,
    'message',json(m.data),'part',json(p.data))) AS c0 FROM part p JOIN message m ON m.id=p.message_id
    WHERE m.session_id=${quote(id)} AND p.session_id=m.session_id ORDER BY p.time_created,p.id;`);
}

export function normalizedOpenCodeRows(snapshot, { id, agent, model }) {
  const result = [];
  for (const row of snapshot) {
    const message = asRecord(row.message), part = asRecord(row.part);
    if (!message || !part || !asString(row.id) || !Number.isFinite(row.created)) continue;
    if (message.role === "assistant" && message.providerID && message.providerID !== openCodeProvider(agent)) {
      throw new Error(`OpenCode conversation changed provider: expected ${openCodeProvider(agent)}`);
    }
    if (message.role === "assistant" && message.modelID && `${message.providerID}/${message.modelID}` !== model) {
      throw new Error("OpenCode conversation changed model during the orchestrator launch");
    }
    const base = { type: "response_item", session_id: id, agent, source_id: row.id,
      timestamp: new Date(row.created).toISOString() };
    if (part.type === "text" && ["user", "assistant"].includes(message.role) && asString(part.text)?.trim()
      && (message.role === "user" || (message.time?.completed && !message.error))) {
      result.push({ ...base, payload: { type: "message", role: message.role, channel: "final",
        content: [{ type: "output_text", text: part.text }] } });
    }
    if (message.role === "assistant" && part.type === "tool" && part.state?.status === "completed") {
      if (part.tool === "bash" && part.state.metadata?.exit !== 0) continue;
      const input = asRecord(part.state.input) || {};
      const name = part.tool === "read" ? "Read" : part.tool === "bash" ? "Bash" : part.tool;
      const args = part.tool === "read" ? { file_path: input.filePath } : input;
      result.push({ ...base, payload: { type: "function_call", call_id: part.callID, name, arguments: JSON.stringify(args) } });
      result.push({ ...base, source_id: `${row.id}:result`, payload: { type: "function_call_output",
        call_id: part.callID, output: asString(part.state.output) || "" } });
    }
  }
  return result;
}

export function appendOpenCodeTranscript(ctx, session) {
  const path = openCodeTranscriptPath(ctx, session.id);
  const meta = { id: session.id, cwd: canonical(ctx.dir), agent: ctx.agent, harness: "opencode", model: ctx.model };
  mkdirSync(dirname(path), { recursive: true });
  if (!existsSync(path)) appendFileSync(path, JSON.stringify({ type: "session_meta", normalized: 1, payload: meta }) + "\n", { mode: 0o600 });
  const body = readFileSync(path, "utf8");
  if (!body.endsWith("\n")) throw new Error("Incomplete normalized OpenCode transcript; refusing to change claim offsets");
  const rows = body.trim().split("\n").map(line => JSON.parse(line));
  if (JSON.stringify(rows[0].payload) !== JSON.stringify(meta)) throw new Error("Normalized OpenCode transcript identity mismatch");
  const seen = new Set(rows.map(row => row.source_id));
  const incoming = normalizedOpenCodeRows(openCodeSnapshot(ctx, session.id), meta).filter(row => !seen.has(row.source_id));
  if (incoming.length) appendFileSync(path, incoming.map(row => JSON.stringify(row)).join("\n") + "\n");
  return path;
}

export function validateOpenCodeTranscript(ctx, id, path) {
  const session = findOpenCodeSession(ctx, { id });
  if (!session || canonical(path) !== canonical(openCodeTranscriptPath(ctx, id))) throw new Error("OpenCode transcript does not belong to this conversation");
  const meta = JSON.parse(readFileSync(path, "utf8").split("\n")[0]);
  if (meta.normalized !== 1 || meta.payload?.id !== id || meta.payload.agent !== ctx.agent
    || canonical(meta.payload.cwd) !== canonical(ctx.dir)) throw new Error("OpenCode transcript identity mismatch");
  normalizedOpenCodeRows(openCodeSnapshot(ctx, id), { id, agent: ctx.agent, model: meta.payload.model });
  return session;
}
