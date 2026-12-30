// The scan on a small made-up project (JS, TypeScript, Swift, Rust, Python) and the route
// extractor checked against hub/access-table.mjs, the real list: at least 95 of 100 found,
// none invented. No network, no model calls; scratch lives in a made temp home.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { scanProject } from "../../lib/project-map/scan.mjs";
import { groupFiles, languageShares } from "../../lib/project-map/group.mjs";
import { extractServerRoutes } from "../../lib/project-map/routes.mjs";
import { ACCESS } from "../../hub/access-table.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");

function fixtureProject() {
  const root = mkdtempSync(join(tmpdir(), "map-scan-"));
  const files = {
    "server/index.mjs": 'import { route } from "./router.mjs";\nexport function serve() { return route(); }\n',
    "server/router.mjs": 'export function route() { return true; }\n',
    "app/main.ts": 'import { serve } from "../server/index.mjs";\nconsole.log(serve());\n',
    "app/View.swift": 'import Foundation\nstruct View { let title: String }\n',
    "tools/cleanup.rs": 'fn main() { println!("clean"); }\n',
    "tools/tidy.py": 'def tidy():\n    return "ok"\n',
    "data/notes.md": "# notes\n",
  };
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(join(root, dirname(p)), { recursive: true });
    writeFileSync(join(root, p), body);
  }
  return { root, files };
}

test("scan sees every language of the made-up project", () => {
  const { root } = fixtureProject();
  const scan = scanProject(root);
  const byLang = new Set(scan.files.filter((f) => f.category === "code").map((f) => f.lang));
  for (const lang of ["javascript", "typescript", "swift", "rust", "python"]) {
    assert.ok(byLang.has(lang), `expected ${lang} in ${[...byLang].join(",")}`);
  }
  const groups = groupFiles(scan.files);
  const kinds = Object.fromEntries(groups.map((g) => [g.id, g.kind]));
  assert.equal(kinds.server, "server");
  assert.equal(kinds.tools, "tool");
  const rust = groups.find((g) => g.id === "tools");
  assert.ok(languageShares(rust).some((l) => l.name === "Rust"));
  assert.ok(languageShares(rust).some((l) => l.name === "Python"));
  // imports between files resolve: server/router.mjs is imported by server/index.mjs
  const router = scan.files.find((f) => f.path === "server/router.mjs");
  const index = scan.files.find((f) => f.path === "server/index.mjs");
  assert.ok(index.imports.some((i) => i.resolved === router.path));
});

const norm = (p) => p.replace(/:[^/]+/g, "*");

test("hub routes: at least 95% of the access table found, none invented", () => {
  const files = ["hub.mjs", ...readdirSync(join(ROOT, "hub")).filter((f) => f.endsWith(".mjs")).map((f) => `hub/${f}`), ...readdirSync(join(ROOT, "hub/routes")).map((f) => `hub/routes/${f}`)];
  const found = [];
  for (const f of files) {
    let src;
    try { src = readFileSync(join(ROOT, f), "utf8"); } catch { continue; }
    for (const r of extractServerRoutes(src)) found.push(r);
  }
  const foundPairs = new Set(found.map((r) => `${r.method} ${norm(r.path)}`));
  const foundPaths = new Set(found.map((r) => norm(r.path)));
  const VERBS = ["GET", "POST", "PUT", "PATCH", "DELETE"];
  const rows = ACCESS.filter((r) => r.method !== "OPTIONS" && r.method !== "HEAD");
  const missing = rows.filter((r) => !foundPairs.has(`${r.method} ${norm(r.path)}`) &&
    !foundPairs.has(`* ${norm(r.path)}`) &&
    !(r.method === "*" && (foundPaths.has(norm(r.path)) || VERBS.some((v) => foundPairs.has(`${v} ${norm(r.path)}`)))));
  const pct = Math.round(((rows.length - missing.length) / rows.length) * 100);
  assert.ok(pct >= 95, `only ${pct}% of ${rows.length} access rows found: ${missing.map((m) => `${m.method} ${m.path}`).join(", ")}`);
  const rowFor = (method, path) => rows.find((a) => norm(a.path) === norm(path) && (a.method === method || a.method === "*"));
  const invented = found.filter((r) => r.method !== "*" ? !rowFor(r.method, r.path) : !rows.some((a) => norm(a.path) === norm(r.path)));
  assert.deepEqual(invented, [], `invented routes: ${invented.map((i) => `${i.method} ${i.path}`).join(", ")}`);
});

test("the extractor teaches the common hand-written server idioms", () => {
  const src = `
export async function route({ req, res, P }) {
  if (P !== "/alpha" || req.method !== "GET") return false;
  const isWrite = P === "/beta" || P === "/beta2";
  if (req.method === "POST" && isWrite) { return ok(); }
  const m = /^\\/dispatch\\/([^/]+)\\/(verify|acceptance)$/.exec(P);
  if (m && req.method === 'POST') { return ok(); }
  if (["GET", "POST"].includes(req.method) && P === "/gamma") { return ok(); }
}`;
  const routes = extractServerRoutes(src);
  const pairs = new Set(routes.map((r) => `${r.method} ${r.path}`));
  for (const expected of ["GET /alpha", "POST /beta", "POST /beta2", "POST /dispatch/:param/verify", "POST /dispatch/:param/acceptance", "GET /gamma", "POST /gamma"]) {
    assert.ok(pairs.has(expected), `missing ${expected} in ${[...pairs].join(", ")}`);
  }
});
