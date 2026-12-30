// oxlint-disable anti-slop/no-runtime-typeof -- SAFETY: agent stdout is untrusted JSON; unwrap only known string envelopes.
// Isolated, tool-free naming calls. Only login stores are linked into a fresh home;
// repository instructions, MCP servers, hooks and user customizations are not loaded.
import { mkdtempSync, mkdirSync, symlinkSync, existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { spawn } from 'node:child_process';
import { parse, stringify } from 'smol-toml';

export const AGENTS = ['codex', 'claude', 'kimi'];
export const CALL_TIMEOUT_MS = 300_000;
export function agentCommand(agent, input, { cwd = process.cwd(), profile } = {}) {
  switch (agent) {
    case 'codex': return { cmd: 'codex', args: ['exec', '--ignore-user-config', '--ignore-rules', '--ephemeral', '--sandbox', 'read-only', '--skip-git-repo-check', '--json', '-c', 'project_doc_max_bytes=0', '-c', 'features.shell_tool=false', '-c', 'features.unified_exec=false', '-c', 'web_search="disabled"', '-C', cwd, '-'], input };
    case 'claude': return { cmd: 'claude', args: ['-p', '--output-format', 'json', '--safe-mode', '--strict-mcp-config', '--tools', '', '--setting-sources', '', '--no-session-persistence', '--system-prompt', 'Describe only the supplied code. Return the requested JSON.'], input };
    case 'kimi': return { cmd: 'kimi', args: ['--prompt', '--stdin', '--output-format', 'stream-json', '--agent-file', profile || join(cwd, 'namer.md'), '--skills-dir', cwd], input };
    default: throw new Error(`Unknown naming agent: ${agent}`);
  }
}

export function isolatedHome({ env = process.env, scratch = tmpdir() } = {}) {
  const directory = mkdtempSync(join(scratch, 'map-namer-'));
  const work = join(directory, 'work');
  mkdirSync(work);
  const original = env.HOME || homedir();
  const homes = { codex: join(directory, '.codex'), claude: join(directory, '.claude'), kimi: join(directory, '.kimi-code') };
  for (const p of Object.values(homes)) mkdirSync(p);
  const link = (src, dest) => { if (existsSync(src)) symlinkSync(src, dest); };
  link(join(env.CODEX_HOME || join(original, '.codex'), 'auth.json'), join(homes.codex, 'auth.json'));
  link(join(env.CLAUDE_CONFIG_DIR || join(original, '.claude'), '.credentials.json'), join(homes.claude, '.credentials.json'));
  const kimi = env.KIMI_CODE_HOME || join(original, '.kimi-code');
  for (const p of ['credentials', 'oauth', 'device_id']) link(join(kimi, p), join(homes.kimi, p));
  try {
    const originalConfig = parse(readFileSync(join(kimi, 'config.toml'), 'utf8'));
    const model = originalConfig.models?.[originalConfig.default_model];
    const provider = originalConfig.providers?.[model?.provider];
    if (model && provider?.oauth) writeFileSync(join(homes.kimi, 'config.toml'), stringify({
      default_model: originalConfig.default_model,
      models: { [originalConfig.default_model]: model },
      providers: { [model.provider]: { type: provider.type, base_url: provider.base_url, oauth: provider.oauth } },
    }));
  } catch { /* A missing login is reported by the CLI, without reading other settings. */ }
  const profile = join(work, 'namer.md');
  writeFileSync(profile, '---\nname: map-namer\ndescription: Describe supplied code in plain words\ntools: []\n---\nUse only the supplied text. Return the requested JSON. Do not use tools.\n');
  const childEnv = { ...env, HOME: directory, CODEX_HOME: homes.codex, CLAUDE_CONFIG_DIR: homes.claude, KIMI_CODE_HOME: homes.kimi };
  delete childEnv.CLAUDECODE;
  return { directory, cwd: work, profile, env: childEnv, close: () => rmSync(directory, { recursive: true, force: true }) };
}

export function runCli({ cmd, args, input, timeoutMs = CALL_TIMEOUT_MS, cwd, env }) {
  return new Promise(resolve => {
    let stdout = '', stderr = '', settled = false, timedOut = false;
    const child = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const finish = value => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', d => { stdout += d; if (stdout.length > 4 * 1024 * 1024) child.kill('SIGKILL'); });
    child.stderr.on('data', d => { stderr = (stderr + d).slice(-2000); });
    child.on('error', () => finish({ ok: false, error: 'Naming command could not start.' }));
    child.on('close', (code, signal) => {
      const result = { ok: code === 0, code, stdout, stderr };
      if (timedOut) result.timedOut = true;
      if (signal) result.error = 'Naming command stopped before answering.';
      finish(result);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

export function createAgentCall(agent, options = {}) {
  const home = isolatedHome(options);
  const sourceEnv = options.env || process.env;
  const original = sourceEnv.HOME || homedir();
  if (agent === 'claude' && !existsSync(join(sourceEnv.CLAUDE_CONFIG_DIR || join(original, '.claude'), '.credentials.json'))) {
    // Keychain-backed sign-in needs the original home; flags and the empty cwd still isolate the call.
    home.env.HOME = original;
    if (sourceEnv.CLAUDE_CONFIG_DIR) home.env.CLAUDE_CONFIG_DIR = sourceEnv.CLAUDE_CONFIG_DIR;
    else delete home.env.CLAUDE_CONFIG_DIR;
  }
  return {
    call: prompt => runCli({ ...agentCommand(agent, prompt, home), cwd: home.cwd, env: home.env, timeoutMs: options.timeoutMs }),
    close: home.close,
  };
}

function json(text) { try { return JSON.parse(text); } catch { return null; } }
/** Unwrap Claude result, Codex item.completed and Kimi assistant messages. */
export function parseAgentAnswer(text) {
  const unwrap = (value, depth = 0) => {
    if (!value || depth > 5) return null;
    if (typeof value === 'string') {
      const raw = value.replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
      return unwrap(json(raw) || json(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)), depth + 1);
    }
    if (value.parts || value.files || value.flows || value.projectSummary) return value;
    if (value.is_error) return null;
    if (typeof value.result === 'string') return unwrap(value.result, depth + 1);
    if (value.type === 'item.completed' && value.item?.type === 'agent_message') return unwrap(value.item.text, depth + 1);
    if (value.type === 'assistant' || value.role === 'assistant') {
      const content = value.message?.content ?? value.content;
      return unwrap(Array.isArray(content) ? content.filter(c => c.type === 'text').map(c => c.text).join('') : content, depth + 1);
    }
    return null;
  };
  const whole = unwrap(text);
  if (whole) return whole;
  let answer = null;
  for (const line of String(text).split('\n')) answer = unwrap(json(line)) || answer;
  return answer;
}
