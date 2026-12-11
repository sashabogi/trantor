import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { asRecord, asString } from "./decode.mjs";

// #15759: modelSettings uses the version ID, without transcript date or context suffixes.
export function canonicalClaudeModel(model) {
  return model.toLowerCase().replace(/\[1m\]|[-:]1m\b/g, "").replace(/[-@]\d{8}$/, "");
}

function nativeMillion(model) {
  if (/fable/.test(model)) return true;
  const version = model.match(/^claude-(opus|sonnet|haiku)-(\d+)(?:-(\d+))?$/);
  if (!version) return false;
  const [, family, major, minor = "0"] = version;
  const number = Number(major) * 100 + Number(minor);
  return number >= ({ opus: 407, sonnet: 500, haiku: 505 }[family]);
}

export function claudeSettings({ env = process.env, home = homedir(), cwd = env.CLAUDE_PROJECT_DIR || process.cwd() } = {}) {
  return [join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "settings.json"),
    join(cwd, ".claude", "settings.json"), join(cwd, ".claude", "settings.local.json")]
    .map(path => {
      try { return asRecord(JSON.parse(readFileSync(path, "utf8"))) || {}; }
      catch { return {}; }
    });
}

function parseWindow(value) {
  if (value === "auto") return "auto";
  const match = String(value ?? "").trim().match(/^(\d+(?:\.\d+)?)([km])?$/i);
  if (!match) return null;
  const tokens = Number(match[1]) * ({ k: 1000, m: 1000000 }[match[2]?.toLowerCase()] || 1);
  return Number.isFinite(tokens) && tokens > 0 ? Math.max(100000, tokens) : null;
}

// CC compacts a fixed reserve below its window (~367k of 400k, ~967k of 1M), and the handoff fires at a
// turn boundary, so it needs runway before that point.
// https://code.claude.com/docs/en/model-config#set-the-auto-compact-window
export const CC_COMPACT_RESERVE = 33000;
export const HANDOFF_RUNWAY = 40000;

// Settings scope wins first; per-model wins over top-level within that scope.
// https://code.claude.com/docs/en/model-config#set-the-auto-compact-window
export function claudeContextWindow(model = "", conf = {}, options = {}) {
  const env = options.env || process.env;
  const settings = options.settings || claudeSettings(options);
  const selected = model || env.ANTHROPIC_MODEL || settings.map(s => asString(s.model)).filter(Boolean).at(-1) || "";
  const canonical = canonicalClaudeModel(selected);
  const native = nativeMillion(canonical);
  const million = native || /\[1m\]|[-:]1m\b/i.test(selected);
  const explicit = Number(env.RELAY_CONTEXT_WINDOW || conf.contextWindow || 0);
  const ours = Number.isFinite(explicit) && explicit > 0 ? explicit : million ? 1000000 : 0;
  let enabled = true, chosen = "auto";
  for (const setting of settings) {
    if (setting.autoCompactEnabled === false || setting.autoCompactEnabled === true) enabled = setting.autoCompactEnabled;
    const perModel = asRecord(asRecord(setting.modelSettings)?.[canonical]);
    const value = parseWindow(perModel?.autoCompactWindow) ?? parseWindow(setting.autoCompactWindow);
    if (value !== null) chosen = value;
  }
  chosen = parseWindow(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW) ?? chosen;
  const modelWindow = env.CLAUDE_CODE_DISABLE_1M_CONTEXT === "1" ? 200000 : million ? 1000000 : ours;
  const defaultWindow = native ? Math.min(400000, modelWindow) : modelWindow;
  const compactWindow = !enabled || env.DISABLE_AUTO_COMPACT === "1" ? 0
    : chosen === "auto" ? defaultWindow : modelWindow ? Math.min(chosen, modelWindow) : chosen;
  // The handoff fires at warnFrac x window; shrink the window so that lands before CC compacts.
  const frac = Number(env.RELAY_CONTEXT_WARN_FRAC || conf.contextWarnFrac || 0.9);
  const warn = frac > 0 && frac < 1 ? Math.min(frac, 0.9) : 0.9;
  const latest = compactWindow ? compactWindow - CC_COMPACT_RESERVE - HANDOFF_RUNWAY : 0;
  const fitted = latest > 0 ? Math.floor(latest / warn) : 0;
  const window = ours && compactWindow ? Math.min(ours, compactWindow) : ours || compactWindow;
  // handoffWindow: the window the handoff measures against, so warnFrac of it lands before compaction.
  const handoffWindow = fitted > 0 && window ? Math.min(window, fitted) : window;
  return { model: selected, configuredWindow: ours, compactWindow, window, handoffWindow };
}

export function claudeContextWarnings(conf = {}, options = {}) {
  const settings = options.settings || claudeSettings(options);
  const models = new Set(["", ...settings.flatMap(s => Object.keys(asRecord(s.modelSettings) || {}))]);
  const warnings = new Set();
  for (const model of models) {
    const result = claudeContextWindow(model, conf, { ...options, settings });
    if (result.compactWindow && result.configuredWindow > result.compactWindow) {
      warnings.add(`Claude ${result.model || "default model"}: configured contextWindow ${result.configuredWindow} exceeds auto-compact window ${result.compactWindow}; handoff uses ${result.window}`);
    }
  }
  return [...warnings];
}
