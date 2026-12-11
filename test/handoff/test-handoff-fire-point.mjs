#!/usr/bin/env node
// #15759: the handoff fires before Claude Code compacts, with runway, at 1M, 400k and 200k windows.
import { claudeContextWindow, CC_COMPACT_RESERVE, HANDOFF_RUNWAY } from "../../lib/claude-context-window.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => { if (cond) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name} ${extra}`); } };
const fire = (settings, conf = { contextWindow: 1000000 }, env = {}) => {
  const r = claudeContextWindow("claude-opus-5-5", conf, { env, settings: [settings] });
  return { ...r, fireAt: Math.round(r.handoffWindow * 0.9) };
};

const m = fire({ autoCompactWindow: 1000000 });
ok("1M: fires at 900k", m.fireAt === 900000, JSON.stringify(m));
const k400 = fire({});
ok("400k auto: fires at 327k", k400.fireAt === 400000 - CC_COMPACT_RESERVE - HANDOFF_RUNWAY, JSON.stringify(k400));
ok("400k auto: fires before CC compacts (~367k)", k400.fireAt < 400000 - CC_COMPACT_RESERVE);
const k200 = fire({ modelSettings: { "claude-opus-5-5": { autoCompactWindow: 200000 } } });
ok("200k: fires at 127k", k200.fireAt === 127000, JSON.stringify(k200));
const off = fire({ autoCompactEnabled: false });
ok("compaction off: our own window rules (900k)", off.fireAt === 900000, JSON.stringify(off));
const lower = fire({}, { contextWindow: 1000000, contextWarnFrac: 0.8 });
ok("a lower warn fraction still lands at or before the runway point", Math.round(lower.handoffWindow * 0.8) <= 327000, JSON.stringify(lower));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
