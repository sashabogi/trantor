#!/usr/bin/env node
// #19113 (the #19280 redesign, finding 8): on a Postgres hub the keeper's mode, drains and live
// reservations survive a restart, like they do on a file hub. Runs against RELAY_TEST_PG_URL when
// set (a private database of its own — the URL names it); otherwise spins a throwaway cluster
// with the initdb and pg_ctl on PATH. Skips loudly when neither exists.
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PgStore } from "../../lib/store-pg.mjs";
import { drillEnv } from "../drill-env.mjs";
import { startTestHub, freePort } from "../lib/test-hub.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
let pass = 0, fail = 0;
const ok = (n, c, x = "") => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ ${n}${x ? " — " + x : ""}`); } };

console.log("# trantor keeper state on Postgres (#19113)");

// --- Section 1: the kv projection carries the fields, on the write side and the read side -------
const src = readFileSync(join(ROOT, "lib", "store-pg.mjs"), "utf8");
const kvFromState = src.slice(src.indexOf("function kvFromState"), src.indexOf("// Diff two entity lists"));
const loadSnapshot = src.slice(src.indexOf("async loadSnapshot"));
console.log("\nThe kv projection keeps the keeper state both ways:");
ok("kvFromState writes keeperMode", /keeperMode\s*:/.test(kvFromState));
ok("kvFromState writes keeperDrains", /keeperDrains\s*:/.test(kvFromState));
ok("kvFromState writes keeperReservations", /keeperReservations\s*:/.test(kvFromState));
ok("loadSnapshot reads keeperMode", /keeperMode\s*:/.test(loadSnapshot));
ok("loadSnapshot reads keeperDrains", /keeperDrains\s*:/.test(loadSnapshot));
ok("loadSnapshot reads keeperReservations", /keeperReservations\s*:/.test(loadSnapshot));

// --- Section 2: a real pg-backed hub, a restart, the keeper state still there --------------------
const haveBin = (b) => spawnSync("sh", ["-c", `command -v ${b}`], { stdio: "ignore" }).status === 0;
let PG_URL = process.env.RELAY_TEST_PG_URL || "";
let cluster = null;
if (!PG_URL && haveBin("initdb") && haveBin("pg_ctl")) {
  cluster = mkdtempSync(join(tmpdir(), "trantor-keeperpg-"));
  const data = join(cluster, "data");
  const init = spawnSync("initdb", ["-D", data, "-U", "trantor", "-A", "trust", "--no-locale", "-E", "UTF8"], { encoding: "utf8" });
  const port = await freePort();
  const start = init.status === 0
    ? spawnSync("pg_ctl", ["-D", data, "-o", `-p ${port} -k '' -c listen_addresses='127.0.0.1'`, "-l", join(cluster, "pg.log"), "-w", "start"], { encoding: "utf8" })
    : null;
  if (start?.status === 0) PG_URL = `postgres://trantor@127.0.0.1:${port}/postgres`;
  else { console.log(`  ✗ could not start a throwaway Postgres — ${(init.stderr || start?.stderr || "").trim().slice(0, 200)}`); fail++; }
}

if (!PG_URL) {
  console.log("\n(live Postgres section skipped — set RELAY_TEST_PG_URL or put initdb/pg_ctl on PATH to run it)");
} else {
  console.log("\nA pg-backed hub restarts and the keeper still knows its mode, drains and slots:");
  const dir = mkdtempSync(join(tmpdir(), "trantor-keeperhub-"));
  mkdirSync(join(dir, ".agent-bus"), { recursive: true });
  const ORG = `keeper${Date.now() % 1e9}`;   // fresh org per run — reruns against a shared DB stay independent
  const env = {
    ...drillEnv(),
    RELAY_DATA_DIR: dir, HOME: dir,
    TRANTOR_NO_UPDATE_CHECK: "1", RELAY_STORE: "pg", RELAY_DATABASE_URL: PG_URL, RELAY_ORG_ID: ORG,
  };
  let BASE = "";
  const post = (p, b) => fetch(BASE + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then(r => r.json()).catch(e => ({ error: String(e) }));
  const get = (p) => fetch(BASE + p).then(r => r.json()).catch(e => ({ error: String(e) }));

  let hub = null;
  const boot = async () => {
    try { hub = await startTestHub({ ticks: true, dir, env }); } catch (e) { hub = null; return false; }
    BASE = hub.base;
    return true;
  };
  const stop = async () => { if (!hub) return; await hub.stop(); hub = null; };

  try {
    ok("the hub boots on RELAY_STORE=pg", await boot(), hub?.stderr.slice(0, 300) || "");
    ok("/health states the mode before anything is set", (await get("/health"))?.keeperMode === "off");

    const mode = await post("/machines/keeper/mode", { mode: "on" });
    ok("the owner sets the mode on", mode?.ok === true && mode.mode === "on", JSON.stringify(mode).slice(0, 200));
    const drain = await post("/machines/keeper/drain", { machine: "loft", reason: "disk care" });
    ok("a drain is set", drain?.ok === true && drain.drained === true, JSON.stringify(drain).slice(0, 200));
    await post("/machines/health", { machine: "buildbox", project: "demo", cpuPct: 10, memUsed: 1e9, memTotal: 32e9, cores: 8, diskFree: 300e9, diskTotal: 500e9, ts: Date.now() });
    const placed = await post("/machines/place", { project: "demo", kind: "seat", count: 1 });
    const reservation = placed?.placements?.[0]?.reservation;
    ok("a placement holds a reservation", !!reservation?.id, JSON.stringify(placed).slice(0, 300));

    // Write the rows, then prove they are on disk before trusting the restart: this isolates a
    // write-side loss from a read-side one.
    await hub.tick("persist");
    const probe = new PgStore({ url: PG_URL });
    await probe.init();
    const onDisk = await probe.loadSnapshot(ORG);
    ok("the mode is on disk", onDisk.keeperMode === "on", String(onDisk.keeperMode));
    ok("the drain is on disk", onDisk.keeperDrains?.loft === "disk care", JSON.stringify(onDisk.keeperDrains));
    ok("the reservation is on disk", (onDisk.keeperReservations || []).some(r => r.id === reservation.id),
      JSON.stringify(onDisk.keeperReservations).slice(0, 200));

    await stop();
    ok("the hub comes back from Postgres", await boot(), hub?.stderr.slice(0, 300) || "");
    const health = await get("/health");
    ok("/health states the mode after the restart", health?.keeperMode === "on", String(health?.keeperMode));
    const view = await get("/machines/keeper");
    ok("the keeper view shows the mode", view?.mode === "on", String(view?.mode));
    ok("the drain survived", view?.drains?.loft === "disk care", JSON.stringify(view?.drains));
    ok("the reservation survived", (view?.reservations || []).some(r => r.id === reservation.id),
      JSON.stringify(view?.reservations).slice(0, 200));
  } finally {
    await stop();
    if (cluster) spawnSync("pg_ctl", ["-D", join(cluster, "data"), "-m", "immediate", "stop"], { stdio: "ignore" });
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
    if (cluster) try { rmSync(cluster, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
