import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { discoverModels, CACHE_TTL_MS, providerNames } from "../../lib/discovery/index.mjs";
import { listModels } from "../../lib/discovery/codex.mjs";
import { command, resultSchema } from "../../lib/discovery/common.mjs";
import { formatModels, runModels } from "../../bin/models.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const now = Date.parse("2026-12-03T12:00:00Z");
const roster = { glm: { cli: "opencode", provider: "zai", providerOc: "zai-coding-plan" },
  custom: { cli: "opencode", providerOc: "lab" } };
const jsonResponse = body => ({ ok: true, json: async () => body });
const options = overrides => ({ home: root, cwd: root, env: {}, now, cachePath: false,
  command: async binary => binary === "kimi" ? JSON.stringify({ models: { "kimi-code/current": { model: "kimi-current" } } })
    : "zai-coding-plan/glm-5.4\nzai-coding-plan/glm-5.4\nlab/glm-5.4\n",
  codexModels: async () => [{ id: "codex-current", aliases: ["current"] }],
  readJson: async () => null,
  fetch: async () => { throw new Error("Unexpected network request"); }, ...overrides });
const rowFor = (rows, provider) => rows.find(row => row.provider === provider);
function fixture(t) {
  const output = join(root, ".agent-bus-out");
  mkdirSync(output, { recursive: true });
  const path = mkdtempSync(join(output, "discovery-"));
  t.after(() => rmSync(path, { force: true, recursive: true }));
  return path;
}
function executable(path, name, source) {
  writeFileSync(join(path, name), `#!${process.execPath}\n${source}`, { mode: 0o755 });
}

test("all native and configured OpenCode providers have source-attributed evidence", async () => {
  const calls = [];
  const rows = await discoverModels(roster, options({ command: async (binary, args) => {
    calls.push([binary, args]);
    return options().command(binary, args);
  } }));
  assert.deepEqual(rows.map(row => row.provider), ["codex", "kimi", "claude", "gemini", "qwen", "agy", "zai-coding-plan", "lab"]);
  rows.forEach(row => resultSchema.parse(row));
  const glm = rowFor(rows, "zai-coding-plan").models;
  assert.equal(glm.length, 1);
  assert.equal(glm[0].id, "zai-coding-plan/glm-5.4");
  assert.equal(glm[0].state, "listed");
  assert.equal(glm[0].checkedAt, new Date(now).toISOString());
  assert.deepEqual(calls.filter(([binary]) => binary === "opencode"), [["opencode", ["models", "--refresh"]]]);
  assert.equal(glm[0].source, "opencode models --refresh");
  assert.equal(rows.some(row => row.models.some(model => model.state === "callable")), false);
});

test("native Qwen does not become an OpenCode provider or disappear without opencode", async () => {
  assert.equal(providerNames({ qwen: { cli: "opencode", providerOc: "qwen" } }).filter(name => name === "qwen").length, 1);
  const rows = await discoverModels(roster, options({ command: async () => { throw new Error("CLI missing"); } }));
  assert.equal(rowFor(rows, "codex").models[0].id, "codex-current");
  for (const provider of ["kimi", "zai-coding-plan", "lab"]) assert.equal(rowFor(rows, provider).models[0].state, "unknown");
});

test("empty or unrelated OpenCode output means unknown, never zero", async () => {
  for (const output of ["", "another/model\nwarning: failed\n"]) {
    const rows = await discoverModels(roster, options({ command: async () => output }));
    const glm = rowFor(rows, "zai-coding-plan");
    assert.equal(glm.models[0].id, null);
    assert.equal(glm.models[0].state, "unknown");
    assert.match(formatModels([glm]), /\?  \[unknown\]/);
    assert.doesNotMatch(formatModels([glm]), /0 models/);
  }
});

test("one OpenCode process serves every provider even when repeated refreshes fail", async t => {
  const path = fixture(t);
  const callsPath = join(path, "calls");
  const models = ["deepseek/deepseek-v4-pro", "zai-coding-plan/glm-5.4", "opencode/big-pickle",
    "google/gemini-current", "kimi-code-plan/kimi-current", "moonshotai/kimi-current", "xai/grok-current",
    "openrouter/vendor/model", "openai/gpt-current", "groq/model"];
  executable(path, "opencode", `
    import { appendFileSync, existsSync } from 'node:fs';
    const repeated = existsSync(${JSON.stringify(callsPath)});
    appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(process.argv.slice(2))+'\\n');
    if (repeated) process.exit(1);
    console.log(${JSON.stringify(models.join("\n"))});
  `);
  const rows = await discoverModels({ deepseek: { providerOc: "deepseek" }, glm: roster.glm }, options({
    env: { PATH: path }, command: (binary, args, ctx) => binary === "opencode"
      ? command(binary, args, ctx) : options().command(binary, args),
  }));
  for (const id of models) {
    const model = rowFor(rows, id.split("/")[0]).models[0];
    assert.equal(model.id, id);
    assert.equal(model.state, "listed");
    assert.equal(model.source, "opencode models --refresh");
    assert.deepEqual(model.aliases, [id.slice(id.indexOf("/") + 1)]);
  }
  assert.deepEqual(readFileSync(callsPath, "utf8").trim().split("\n").map(JSON.parse), [["models", "--refresh"]]);
});

test("a missing catalog provider stays unknown and catalog failures preserve their reason", async () => {
  const missing = await discoverModels(roster, options({ command: async () => "byok/new-model\n" }));
  assert.match(rowFor(missing, "zai-coding-plan").models[0].reason, /absent from the OpenCode catalog/);
  const failed = await discoverModels(roster, options({ command: async () => { throw new Error("OpenCode fixture timeout"); } }));
  for (const provider of ["zai-coding-plan", "lab"]) {
    const model = rowFor(failed, provider).models[0];
    assert.equal(model.state, "unknown");
    assert.equal(model.id, null);
    assert.equal(model.reason, "OpenCode fixture timeout");
  }
});

test("Kimi keeps returned aliases without persisting credential fields", async () => {
  const rows = await discoverModels({}, options({ command: async () => JSON.stringify({
    providers: { managed: { apiKey: "SECRET" } }, models: { current: { model: "kimi-latest" }, stable: { model: "kimi-latest" } },
  }) }));
  const kimi = rowFor(rows, "kimi");
  assert.deepEqual(kimi.models[0].aliases, ["current", "stable"]);
  assert.equal(kimi.models[0].state, "listed");
  assert.doesNotMatch(JSON.stringify(rows), /SECRET/);
});

test("Claude follows API pagination and scopes entitlement to the API credential", async () => {
  const calls = [];
  const rows = await discoverModels({}, options({ env: { ANTHROPIC_API_KEY: "secret" }, fetch: async (url, init) => {
    calls.push([url, init]);
    return jsonResponse(calls.length === 1 ? { data: [{ id: "claude-first" }], has_more: true, last_id: "claude-first" }
      : { data: [{ id: "claude-next" }], has_more: false, last_id: "claude-next" });
  } }));
  assert.equal(calls.length, 2);
  assert.equal(calls[1][0].searchParams.get("after_id"), "claude-first");
  assert.equal(calls[0][1].headers["x-api-key"], "secret");
  assert.equal(calls[0][1].redirect, "error");
  assert.deepEqual(rowFor(rows, "claude").models.map(model => model.id), ["claude-first", "claude-next"]);
  assert.equal(rowFor(rows, "claude").models[0].state, "entitled");
  assert.match(rowFor(rows, "claude").models[0].reason, /subscription, quota and inference remain unchecked/);
});

test("Gemini follows page tokens, keeps generation models and does not leak its API key", async () => {
  const calls = [];
  const rows = await discoverModels({}, options({ env: { GEMINI_API_KEY: "secret" }, fetch: async (url, init) => {
    calls.push([url, init]);
    return jsonResponse(calls.length === 1 ? { models: [
      { name: "models/gemini-first", supportedGenerationMethods: ["generateContent"] },
      { name: "models/embedding", supportedGenerationMethods: ["embedContent"] },
      { name: "models/metadata-only" },
    ], nextPageToken: "next" } : { models: [{ name: "models/gemini-next", supportedGenerationMethods: ["generateContent"] }] });
  } }));
  assert.equal(calls[1][0].searchParams.get("pageToken"), "next");
  assert.equal(calls[0][1].headers["x-goog-api-key"], "secret");
  const models = rowFor(rows, "gemini").models;
  assert.deepEqual(models.map(model => model.id), ["gemini-first", "gemini-next"]);
  assert.deepEqual(models[0].aliases, ["models/gemini-first"]);
  assert.equal(models[0].state, "listed");
  assert.doesNotMatch(JSON.stringify(rows), /secret/);
});

test("Gemini omitted methods do not imply generation support; invalid types still reject the catalog", async () => {
  for (const methods of [undefined, "generateContent", [42]]) {
    const rows = await discoverModels({}, options({ env: { GEMINI_API_KEY: "secret" }, fetch: async () => jsonResponse({
      models: [{ name: "models/no-generation", supportedGenerationMethods: methods }],
    }) }));
    const model = rowFor(rows, "gemini").models[0];
    assert.equal(model.state, "unknown");
    assert.equal(model.id, null);
    assert.match(model.reason, methods === undefined ? /no models/ : /malformed model data/);
  }
});

test("HTTP rejection, malformed bodies and repeated cursors yield unknown without partial success", async () => {
  for (const fetch of [
    async () => ({ ok: false, status: 401 }),
    async () => jsonResponse({ data: [{ id: "first" }], has_more: true, last_id: "first" }),
    async () => jsonResponse({ data: "invalid secret body" }),
    async () => { throw new Error("secret network detail"); },
  ]) {
    const rows = await discoverModels({}, options({ env: { ANTHROPIC_API_KEY: "secret" }, fetch }));
    assert.equal(rowFor(rows, "claude").models[0].state, "unknown");
    assert.equal(rowFor(rows, "claude").models[0].id, null);
    assert.doesNotMatch(JSON.stringify(rows), /secret/);
  }
});

test("custom Claude/Vertex backends do not receive unrelated public catalog credentials", async () => {
  const rows = await discoverModels({}, options({ env: { ANTHROPIC_API_KEY: "key", ANTHROPIC_BASE_URL: "https://gateway.invalid",
    GEMINI_API_KEY: "key", GOOGLE_GENAI_USE_VERTEXAI: "true" } }));
  assert.match(rowFor(rows, "claude").models[0].reason, /custom API backend/);
  assert.match(rowFor(rows, "gemini").models[0].reason, /Vertex/);
});

test("Qwen project modelProviders replaces the user catalog and never implies entitlement", async () => {
  const home = join(root, "user");
  const rows = await discoverModels({}, options({ home, readJson: async path => path.startsWith(home)
    ? { modelProviders: { openai: [{ id: "user-model" }] } }
    : { modelProviders: { openai: [{ id: "project-model" }] } } }));
  const qwen = rowFor(rows, "qwen");
  assert.deepEqual(qwen.models.map(model => model.id), ["project-model"]);
  assert.equal(qwen.models[0].source, join(root, ".qwen", "settings.json"));
  assert.equal(qwen.models[0].state, "listed");
});

test("Qwen OAuth-only and empty configurations remain explicitly unknown", async () => {
  for (const settings of [null, {}, { modelProviders: {} }]) {
    const rows = await discoverModels({}, options({ readJson: async () => settings }));
    assert.equal(rowFor(rows, "qwen").models[0].state, "unknown");
  }
});

test("cache preserves checkedAt, expires at TTL, refreshes on demand and stores no credentials", async t => {
  const path = fixture(t);
  const cachePath = join(path, "cache.json");
  let calls = 0;
  const opts = options({ cachePath, env: { KIMI_API_KEY: "never-persist-this" }, command: async (...args) => {
    calls++;
    return options().command(...args);
  } });
  const first = await discoverModels(roster, opts);
  const count = calls;
  assert.deepEqual(await discoverModels(roster, { ...opts, now: now + 10 }), first);
  assert.equal(calls, count);
  await discoverModels(roster, { ...opts, now: now + CACHE_TTL_MS });
  assert.equal(calls, count * 2);
  await discoverModels(roster, { ...opts, now: now + CACHE_TTL_MS + 1, refresh: true });
  assert.equal(calls, count * 3);
  await discoverModels(roster, { ...opts, now: now + CACHE_TTL_MS + 2, env: { KIMI_API_KEY: "changed" } });
  assert.equal(calls, count * 4);
  assert.doesNotMatch(readFileSync(cachePath, "utf8"), /never-persist-this|changed/);
});

test("malformed and future-dated caches are refreshed", async t => {
  const cachePath = join(fixture(t), "cache.json");
  const opts = options({ cachePath });
  writeFileSync(cachePath, "not json");
  await discoverModels({}, opts);
  const cache = JSON.parse(readFileSync(cachePath, "utf8"));
  cache.rows[0].models[0].checkedAt = new Date(now + 10000).toISOString();
  writeFileSync(cachePath, JSON.stringify(cache));
  const rows = await discoverModels({}, opts);
  assert.equal(rows[0].models[0].checkedAt, new Date(now).toISOString());
});

test("cache from the per-provider refresh implementation is discarded", async t => {
  const cachePath = join(fixture(t), "cache.json");
  const opts = options({ cachePath });
  await discoverModels(roster, opts);
  const cache = JSON.parse(readFileSync(cachePath, "utf8"));
  cache.version = 1;
  rowFor(cache.rows, "zai-coding-plan").models[0] = { id: null, aliases: [], state: "unknown",
    source: "opencode models zai-coding-plan --refresh", checkedAt: new Date(now).toISOString(),
    reason: "opencode discovery command failed or timed out" };
  writeFileSync(cachePath, JSON.stringify(cache));
  const rows = await discoverModels(roster, opts);
  assert.equal(rowFor(rows, "zai-coding-plan").models[0].state, "listed");
  assert.equal(JSON.parse(readFileSync(cachePath, "utf8")).version, 2);
});

test("Codex performs initialization, paginates JSONL and exits its child before resolving", async t => {
  const path = fixture(t);
  const pidPath = join(path, "pid");
  executable(path, "codex", `
    import { createInterface } from 'node:readline';
    import { writeFileSync } from 'node:fs';
    writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
    let initialized = false;
    createInterface({ input: process.stdin }).on('line', line => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') console.log(JSON.stringify({id:msg.id,result:{}}));
      if (msg.method === 'initialized') initialized = true;
      if (msg.method === 'model/list') {
        if (!initialized) process.exit(9);
        const model = msg.params.cursor ? 'codex-two' : 'codex-one';
        console.log(JSON.stringify({id:msg.id,result:{data:[{id:model+'-alias',model}],nextCursor:msg.params.cursor?null:'page-two'}}));
      }
    });
  `);
  const models = await listModels({ env: { PATH: path }, cwd: root, timeoutMs: 3000 });
  assert.deepEqual(models.map(model => model.id), ["codex-one", "codex-two"]);
  const pid = Number(readFileSync(pidPath, "utf8"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("Codex timeout kills a child that ignores SIGTERM", async t => {
  const path = fixture(t);
  const pidPath = join(path, "pid");
  executable(path, "codex", `
    import { writeFileSync } from 'node:fs';
    writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
    process.on('SIGTERM', () => {});
    setInterval(() => {}, 1000);
  `);
  await assert.rejects(listModels({ env: { PATH: path }, cwd: root, timeoutMs: 500 }), /timed out/);
  const pid = Number(readFileSync(pidPath, "utf8"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("missing and failed CLIs expose actionable failures without stderr secrets", async t => {
  const path = fixture(t);
  const ctx = { env: { PATH: path }, cwd: root, timeoutMs: 2000 };
  await assert.rejects(command("missing", [], ctx), /not installed/);
  executable(path, "broken", "console.error('private-secret'); process.exit(1);");
  await assert.rejects(command("broken", [], ctx), error => /failed or timed out/.test(error.message) && !error.message.includes("private-secret"));
  await assert.rejects(listModels(ctx), /could not start/);
});

test("CLI --all --json emits every provider and provider aliases select the same result", async () => {
  const output = [];
  const opts = { ...options(), world: { roster }, output: line => output.push(line) };
  const rows = await runModels(["--all", "--json"], opts);
  assert.deepEqual(JSON.parse(output[0]), rows);
  output.length = 0;
  await runModels(["--all"], opts);
  assert.equal(output[0], formatModels(rows));
  output.length = 0;
  const selected = await runModels(["glm", "--json"], opts);
  assert.deepEqual(selected.map(row => row.provider), ["zai-coding-plan"]);
  await assert.rejects(runModels(["--invalid"], opts), /Usage/);
  await assert.rejects(runModels(["--all", "glm"], opts), /Choose/);
});

function legacyCli(t) {
  const home = fixture(t);
  const bin = join(home, "bin");
  const store = join(home, ".token-scrooge");
  const catalog = join(home, "models.json");
  const calls = join(home, "calls.jsonl");
  mkdirSync(bin);
  mkdirSync(store);
  writeFileSync(join(store, "registry.json"), JSON.stringify({ models: {}, providers: {} }));
  const caps = join(store, "capabilities.json");
  writeFileSync(caps, JSON.stringify({
    "deepseek-v4-pro": { coding: 99 },
    "qwen3.8-flash": { coding: 60, cost_in: 0.1, cost_out: 0.2 },
    "qwen3.8-max": { coding: 76.2, cost_in: 2, cost_out: 6 },
  }));
  writeFileSync(catalog, JSON.stringify(["zai-coding-plan/deepseek-v4-pro", "zai-coding-plan/qwen3.8-flash"]));
  executable(bin, "opencode", `
    import { appendFileSync, readFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    appendFileSync(${JSON.stringify(calls)}, JSON.stringify(['opencode', ...args])+'\\n');
    const models = JSON.parse(readFileSync(${JSON.stringify(catalog)}, 'utf8'));
    console.log(models.filter(id => id.startsWith(args[1]+'/')).join('\\n'));
  `);
  for (const name of ["codex", "kimi"]) executable(bin, name, `
    import { appendFileSync } from 'node:fs';
    appendFileSync(${JSON.stringify(calls)}, '${name} unexpected discovery');
    process.exit(1);
  `);
  const run = args => {
    const result = spawnSync(process.execPath, [join(root, "bin/models.mjs"), ...args], {
      cwd: root, encoding: "utf8", timeout: 15000,
      env: { HOME: home, PATH: `${bin}:${process.env.PATH}`, SCROOGE_HOME: store, SCROOGE_ENV_FILE: "",
        AGENT_BUS_DIR: join(home, "bus"), TRANTOR_SECRETS_BACKEND: "none" },
    });
    assert.equal(result.status, 0, result.stderr);
    return stripVTControlCharacters(result.stdout);
  };
  return { run, caps, catalog, calls };
}

test("plain metered provider detail caps the display, labels unpriced models and routes the full catalog", t => {
  const { run, catalog } = legacyCli(t);
  const models = ["deepseek-v4-pro", "qwen3.8-flash",
    ...Array.from({ length: 58 }, (_, i) => `unpriced-${i}`), "qwen3.8-max"];
  writeFileSync(catalog, JSON.stringify(models.map(id => `openrouter/${id}`)));
  const output = run(["openrouter"]);
  assert.match(output, /^openrouter — 61 live models\n/);
  assert.match(output, /  openrouter\/deepseek-v4-pro \(unpriced\)/);
  assert.equal(output.split("\n").filter(line => line.startsWith("  openrouter/")).length, 60);
  assert.match(output, /… \+1 more/);
  for (const difficulty of ["easy", "medium", "hard"]) {
    assert.match(output, new RegExp(`${difficulty} +→ openrouter/qwen3.8-${difficulty === "hard" ? "max" : "flash"}`));
  }
  assert.doesNotMatch(output, /scores |checkedAt:|source:/);
});

test("plain GLM detail routes unpriced plan models by capability and preserves its provider alias", t => {
  const { run } = legacyCli(t);
  const output = run(["GLM"]);
  assert.match(output, /^zai-coding-plan — 2 live models\n/);
  assert.match(output, /  zai-coding-plan\/deepseek-v4-pro \(unpriced\)/);
  for (const difficulty of ["easy", "medium", "hard"]) {
    assert.match(output, new RegExp(`${difficulty} +→ zai-coding-plan/deepseek-v4-pro`));
  }
  assert.equal(run(["zai-coding-plan"]), output);
});

test("plain provider detail preserves missing and stale score warnings", t => {
  const { run, caps } = legacyCli(t);
  const stale = new Date(Date.now() - 10 * 86400e3);
  utimesSync(caps, stale, stale);
  assert.match(run(["glm"]), /\(scores 10d old — run scrooge-capabilities to \(re\)score the catalog for accurate difficulty routing\)/);
  rmSync(caps);
  assert.match(run(["glm"]), /\(scores missing — run scrooge-capabilities to \(re\)score the catalog for accurate difficulty routing\)/);
});

test("no-argument CLI keeps the crew summary without running native discovery", t => {
  const { run, calls } = legacyCli(t);
  const output = run([]);
  assert.match(output, /^CREW MODELS — opencode-driven seats \(● available now\)\n/);
  assert.match(output, /glm +zai-coding-plan +2 live models +trantor models glm/);
  assert.match(output, /detail \+ routing preview: trantor models <provider>/);
  assert.doesNotMatch(output, /checkedAt:|source:|codex|kimi/);
  const invoked = readFileSync(calls, "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(invoked.length > 0);
  for (const args of invoked) assert.deepEqual(args.slice(0, 2), ["opencode", "models"]);
});

test("plain provider detail preserves the empty catalog message", t => {
  const { run } = legacyCli(t);
  assert.equal(run(["unknown-provider"]), "No live models for 'unknown-provider' (opencode offline / no key / unknown provider).\n");
});

test("installed CLI entrypoint lists native providers without opencode on PATH", t => {
  const home = fixture(t);
  const bin = join(home, "bin");
  mkdirSync(bin);
  const response = spawnSync(process.execPath, [join(root, "bin/cli.mjs"), "models", "--all", "--json", "--no-cache"], {
    cwd: root, encoding: "utf8", timeout: 15000,
    env: { HOME: home, PATH: bin, AGENT_BUS_DIR: join(home, "bus"), TRANTOR_SECRETS_BACKEND: "none" },
  });
  assert.equal(response.status, 0, response.stderr);
  const rows = JSON.parse(response.stdout);
  for (const provider of ["codex", "kimi", "claude", "gemini", "qwen", "zai-coding-plan"]) {
    assert.equal(rowFor(rows, provider).models[0].state, "unknown");
    assert.ok(rowFor(rows, provider).models[0].reason);
  }
});


test("OpenCode discovers credential-only providers absent from Trantor's roster", async () => {
  const rows = await discoverModels({}, options({ command: async (binary, args) => {
    if (binary === "opencode" && args[1] === "--refresh") return "byok/new-model\nbyok/second-model\nwarning: connecting\n";
    return options().command(binary, args);
  } }));
  assert.deepEqual(rowFor(rows, "byok").models.map(model => model.id), ["byok/new-model", "byok/second-model"]);
});
