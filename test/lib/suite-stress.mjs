// --stress: one suite several times over while every core is kept busy, inside a time limit.
import { spawn } from "node:child_process";
import { cpus } from "node:os";

const BURN = `const end = Date.now() + Number(process.argv[1]), parent = process.ppid;
while (Date.now() < end && process.ppid === parent) { const t = Date.now() + 200; while (Date.now() < t); }`;

export function stressOptions(flag) {
  const number = (name, fallback, least) => {
    const value = Number(flag(name) ?? fallback);
    if (!Number.isInteger(value) || value < least) throw new Error(`${name} takes a whole number of at least ${least}`);
    return value;
  };
  return { runs: number("--runs", 5, 1), busy: number("--busy", cpus().length, 0), limitMs: number("--stress-limit", 600_000, 1000) };
}

export function stressSuite(suites, name) {
  const exact = suites.filter(s => s.rel === name);
  const found = exact.length ? exact : suites.filter(s => s.rel.includes(name));
  if (found.length === 1) return found[0];
  throw new Error(found.length ? `--stress needs one suite, ${name} matches: ${found.map(s => s.rel).join(", ")}` : `no suite matches --stress ${name}`);
}

// Each burner also ends by itself at the limit or when the runner dies.
function keepBusy(count, limitMs) {
  const burners = Array.from({ length: count }, () => spawn(process.execPath, ["-e", BURN, String(limitMs)], { stdio: "ignore" }));
  return () => { for (const b of burners) b.kill("SIGKILL"); };
}

/// `run(suite)` runs it once. True only when every asked-for run was green.
export async function stress(suite, { runs, busy, limitMs }, run, report) {
  const deadline = Date.now() + limitMs;
  const stopLoad = keepBusy(busy, limitMs);
  let green = 0, red = 0;
  console.log(`\n# stress ${suite.rel}: ${runs} runs, ${busy} busy processes, at most ${limitMs / 1000}s\n`);
  try {
    while (green + red < runs) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      const own = suite.timeoutMs || run.timeoutMs;
      const r = await run({ ...suite, timeoutMs: Math.min(own, left) });
      if (r.timedOut && left < own) { console.log(`  run ${green + red + 1} was cut by the time limit`); report(r); break; }
      const ok = r.code === 0;
      if (ok) green++; else red++;
      console.log(`  run ${green + red}/${runs} ${ok ? "green" : "red"} (${(r.ms / 1000).toFixed(1)}s)`);
      if (!ok) report(r);
      if (r.missing) break;
    }
  } finally { stopLoad(); }
  const done = green + red;
  console.log(`\nstress ${suite.rel}: ${green} green, ${red} red, ${done} of ${runs} runs${done < runs ? " finished" : ""}`);
  return green === runs;
}
