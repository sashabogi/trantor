// #17738: an env file is known by its name, also when that does not start with ".env". It stays here and is named.
import { PROJECT, allContent, cloned, ok, saved, started } from "./_world.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { nameReason } from "../../lib/carry/policy.mjs";

const cli = fileURLToPath(new URL("../../bin/cli.mjs", import.meta.url));
const ENV = ["env.local", ".flaskenv", "env", "ENV.Production", "config/env.staging.local", ".env-local", ".env_prod", ".env~", "env-prod.bak",
  "env.list", ".dotenv", ".envfile", "env.txt"];

test("env files by name are known, source and templates are not", () => {
  for (const path of ENV) assert.match(nameReason(path), /environment files/, path);
  for (const path of ["env.ts", "env.test.ts", "env.local.js", "src/env/index.js", "env.d.ts", "environment.yml", "env.example", ".env-sample",
    "env.template", ".env.example", "envelope.txt", "env.md", "test/env.mjs", ".github/x.yml"]) assert.equal(nameReason(path), "", path);
});

test("env files with other names never reach the save server, and the save names them", async () => {
  const { laptop: a, desk: b, vault } = cloned(started());
  for (const path of ENV) a.put(path, "PASS=plainsecretvalue9\n");
  a.put("env.staged", "x\n"); a.put("notes.txt", "travels\n");
  a.git("add", ".flaskenv");
  const row = await saved(a), named = row.skipped.map(entry => entry.path);
  for (const path of ENV) assert.ok(named.includes(path), path);
  assert.doesNotMatch(allContent(vault, a.env), /plainsecretvalue/);
  const shown = execFileSync(process.execPath, [cli, "carry", "save", PROJECT], { env: a.env, cwd: a.home, encoding: "utf8", timeout: 45_000 });
  assert.match(shown, /not carried: env\.local, environment files stay on this machine/);
  assert.match(shown, /not carried: \.flaskenv, environment files/);
  ok(await b.restore(), "restored");
  assert.equal(b.read("notes.txt"), "travels\n"); assert.equal(b.has("env.local"), false); assert.equal(b.has(".flaskenv"), false);
  assert.equal(a.read("env.local"), "PASS=plainsecretvalue9\n");
});

test("a commit with such a file stays here and says why", async () => {
  const { laptop: a, vault } = started();
  a.put("env.local", "PASS=plainsecretvalue9\n"); a.git("add", "-A"); a.git("commit", "-qm", "by mistake");
  const row = await saved(a);
  assert.ok(row.held.some(entry => entry.path === "env.local" && /environment files/.test(entry.reason)));
  assert.doesNotMatch(allContent(vault, a.env), /plainsecretvalue/);
});
