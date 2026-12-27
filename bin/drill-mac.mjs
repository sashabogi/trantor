import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { tofuEnroll } from "../lib/enroll.mjs";
import { generate } from "../lib/identity.mjs";
import { sfetch } from "../lib/signed-fetch.mjs";
import { createBrowserClient } from "../lib/browser-client.mjs";
import { asString } from "../lib/decode.mjs";
import { shellQuote } from "./crew/core.mjs";
import { checkSocketHome, startDrillHub, stopChild } from "./drill-seams.mjs";
import { browser, chat, CHECKS, ownWords, phoneAnswerLate, restored, terminal, until, windowFixture, workspace } from "./drill-mac-checks.mjs";
import { reportPath, runReported } from "./drill-mac-report.mjs";

const ROOT = dirname(import.meta.dirname);
const PROJECT = "drill-desktop";
const read = path => readFileSync(path, "utf8");
const json = (path, data) => writeFileSync(path, JSON.stringify(data), { mode: 0o600 });
const run = (cmd, args, options) => execFileSync(cmd, args, {
  encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"], ...options,
});

export function scratch() {
  // A macOS Unix socket path has only 103 usable bytes, including the server's suffix.
  const dir = resolve(".agent-bus-out");
  mkdirSync(dir, { recursive: true });
  const home = join(realpathSync(dir), randomBytes(3).toString("base64url").replaceAll("_", "-").slice(0, 3));
  checkSocketHome(home);
  mkdirSync(home, { mode: 0o700 });
  return home;
}

export function privateEnv(home, hubEnv) {
  const env = {
    ...hubEnv, HOME: home, CFFIXED_USER_HOME: home, TMPDIR: join(home, "tmp"),
    HERDR_SOCKET_PATH: join(home, "h"), XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local/share"), XDG_CACHE_HOME: join(home, ".cache"),
    XDG_STATE_HOME: join(home, ".local/state"), CLAUDE_CONFIG_DIR: join(home, ".claude"),
    ZDOTDIR: home, TRANTOR_DEV_ROOT: join(home, "projects"), TRANTOR_ROOT: ROOT,
  };
  for (const key of Object.keys(env)) {
    if (/^(GIT_|CLAUDE_SESSION|CLAUDE_PROJECT|CLAUDE_PID|XDG_RUNTIME_DIR|BASH_ENV|ENV$)/.test(key)) delete env[key];
  }
  return env;
}

function childProcess(cmd, args, options) {
  const child = spawn(cmd, args, { ...options, stdio: "ignore" });
  let failed;
  child.on("error", error => { failed = error; });
  return {
    pid() {
      if (failed) throw failed;
      if (!child.pid || child.exitCode !== null || child.signalCode) throw new Error(`${cmd} exited before proof`);
      return child.pid;
    },
    stop: () => child.pid ? stopChild(child) : undefined,
  };
}

function scrollPane(path, pane_id, offset_from_bottom) {
  const method = offset_from_bottom === undefined ? "pane.get" : "pane.scroll";
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    let data = "";
    socket.setTimeout(3000, () => socket.destroy(new Error(`${method} timeout`)));
    socket.on("error", reject);
    socket.on("connect", () => socket.write(JSON.stringify({
      id: "drill", method, params: { pane_id, offset_from_bottom },
    }) + "\n"));
    socket.on("close", () => reject(new Error(`${method} closed without scroll data`)));
    socket.on("data", chunk => {
      data += chunk;
      if (!data.includes("\n")) return;
      socket.destroy();
      try {
        const scroll = JSON.parse(data.split("\n")[0]).result?.pane?.scroll;
        if (!scroll) throw new Error(`${method} returned no scroll data`);
        resolve(scroll);
      } catch (error) { reject(error); }
    });
  });
}

export function claudeSettings(home, project) {
  const command = [process.execPath, join(ROOT, "hooks/ask-sidecar.mjs")].map(shellQuote).join(" ");
  const hooks = {};
  for (const event of ["PreToolUse", "PermissionRequest", "PostToolUse", "PostToolUseFailure"]) {
    hooks[event] = [{ matcher: "AskUserQuestion", hooks: [{ type: "command", command }] }];
  }
  mkdirSync(join(home, ".claude"), { recursive: true });
  json(join(home, ".claude/settings.json"), { hooks });
  // Claude Code reads .claude.json from CLAUDE_CONFIG_DIR when it is set (privateEnv sets it).
  const state = { hasCompletedOnboarding: true, theme: "dark", projects: { [project]: { hasTrustDialogAccepted: true } } };
  for (const dir of [home, join(home, ".claude")]) json(join(dir, ".claude.json"), state);
}

export function paneEnv(env, source = process.env, execute = run) {
  let token = source.CLAUDE_CODE_OAUTH_TOKEN;
  if (!token && source.TRANTOR_NO_KEYCHAIN !== "1") {
    try {
      const raw = execute("/usr/bin/security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"], { timeout: 4000 });
      token = JSON.parse(raw)?.claudeAiOauth?.accessToken;
    } catch {
      // Both JSON errors and subprocess errors can include credential bytes.
      return env;
    }
  }
  return asString(token) ? { ...env, CLAUDE_CODE_OAUTH_TOKEN: token } : env;
}

async function privatePane(env, bus, project, children) {
  const socket = env.HERDR_SOCKET_PATH;
  if (existsSync(socket)) throw new Error("Refusing to reuse a herdr socket");
  const serverEnv = paneEnv(env);
  const server = childProcess("herdr", ["server"], { cwd: project, env: serverEnv });
  children.push(server);
  const ready = () => {
    server.pid();
    return existsSync(socket) && statSync(socket).isSocket();
  };
  await until("private herdr socket", ready);
  // herdr adds -client.sock for attaches. Rust reads the API socket at its default path.
  symlinkSync(socket, checkSocketHome(env.HOME));
  const herdr = (...args) => {
    if (!ready()) throw new Error("Private herdr unavailable");
    return run("herdr", args, { cwd: project, env });
  };
  const created = JSON.parse(herdr("workspace", "create", "--cwd", project, "--label", PROJECT, "--no-focus")).result;
  const id = created.root_pane.pane_id;
  const ws = created.workspace.workspace_id;
  if (!ws || !id?.startsWith(`${ws}:`)) throw new Error("No private root pane");
  writeFileSync(join(bus, "crew-windows.txt"), `${PROJECT}\therdrws\t__ws__\t${ws}\n${PROJECT}\torch\t__orch__\t${id}\n`);
  const pane = (op, ...args) => herdr("pane", op, id, ...args);
  const readPane = () => pane("read", "--source", "recent", "--lines", "100", "--format", "text");
  return {
    pane, readPane, scroll: offset => scrollPane(socket, id, offset),
    openAsk: sid => JSON.parse(read(join(bus, "asks", `${sid}.json`))),
    freezeHerdr: () => {
      const pid = server.pid();
      process.kill(pid, "SIGSTOP");
      return () => process.kill(pid, "SIGCONT");
    },
    startClaude: async () => {
      if (!serverEnv.CLAUDE_CODE_OAUTH_TOKEN) throw new Error("No Claude OAuth login available to the private pane");
      claudeSettings(env.HOME, project);
      herdr("integration", "install", "claude");
      const sid = randomUUID();
      pane("run", `env -u CLAUDECODE -u CLAUDE_CODE_CHILD_SESSION claude --session-id ${sid} --model haiku --setting-sources user --tools AskUserQuestion`);
      await until("Claude ready with a private session", () => {
        const agent = JSON.parse(herdr("agent", "get", id)).result?.agent;
        return agent?.agent_session?.value === sid && agent.agent_status === "idle";
      }, 60000);
      writeFileSync(join(bus, "orch-sessions.txt"), `${PROJECT}\t${sid}\n`);
      return sid;
    },
    prompt: text => herdr("agent", "prompt", id, text),
    transcript: sid => read(join(env.HOME, ".claude/projects", project.replace(/[/.]/g, "-"), `${sid}.jsonl`)),
  };
}

// The fixed Developer rail does not change width with the window. Give this disposable hub
// its own owner and select Orchestrator while retaining click-only git actions.
export async function configureDrillProject(hub, bus) {
  const owner = { ...generate(), name: "drill-owner", kind: "human", createdAt: Date.now() };
  if (!await tofuEnroll(hub.url, owner, "human")) throw new Error("Private drill owner enrollment failed");
  mkdirSync(join(bus, "keys"), { recursive: true });
  json(join(bus, "keys", "drill-owner.json"), owner);
  const clicks = { land: "click", push: "click", integrate: "click" };
  for (const [method, path, data] of [
    ["POST", "/project", { project: PROJECT, brief: "Throwaway desktop drill" }],
    ["PUT", `/projects/${PROJECT}/git-policy`, { mode: "orchestrator", overrides: { orchestrator: clicks }, revision: 0 }],
  ]) {
    const response = await sfetch(hub.url + path, {
      method, headers: { "content-type": "application/json" }, body: JSON.stringify(data), signal: AbortSignal.timeout(5000),
    }, owner);
    if (!response.ok) throw new Error(`Private drill ${path} failed (${response.status})`);
  }
  // Requests signed the way the phone's are.
  return async (method, path, data) => {
    const response = await sfetch(hub.url + path, {
      method, signal: AbortSignal.timeout(5000),
      ...(data && { headers: { "content-type": "application/json" }, body: JSON.stringify({ project: PROJECT, ...data }) }),
    }, owner);
    return response.json();
  };
}

async function setup(home, children) {
  const bus = join(home, "b");
  const hub = await startDrillHub(home, bus, "enforce");
  children.push({ stop: () => stopChild(hub.child) });
  const env = privateEnv(home, hub.env);
  const project = join(env.TRANTOR_DEV_ROOT, PROJECT);
  for (const dir of [project, env.TMPDIR, dirname(checkSocketHome(home))]) mkdirSync(dir, { recursive: true });
  run("git", ["init", "-q", project], { env });
  const asOwner = await configureDrillProject(hub, bus);
  // The app's local_hub_ensure starts a second hub on the default port for literal localhost pins.
  const url = hub.url.replace("127.0.0.1", "127.1");
  json(join(bus, "config.json"), {
    url, machineLabel: "drill-mac", hubs: { [PROJECT]: url }, onboarding: { flowVersion: 2, closedAt: Date.now(), lastCompletedStep: null },
  });
  const probe = join(home, "frames");
  run("/usr/bin/swiftc", ["-module-cache-path", join(home, "modules"), join(import.meta.dirname, "drill-mac-frames.swift"), "-o", probe], { env, timeout: 90000 });
  const frames = (...args) => JSON.parse(run(probe, args, { env, timeout: 5000 }));
  const app = createBrowserClient({ project: PROJECT, busDir: bus, session: randomUUID(), label: PROJECT, timeoutMs: 8000, waitMs: 0 });
  return { app, asOwner, env, bus, project, frames, url: `${hub.url}/health`, marker: randomBytes(4).toString("hex") };
}

export async function exercise(binary, record) {
  const home = scratch();
  const children = [];
  const results = {};
  const check = async (name, fn) => {
    try { results[name] = { status: "pass", evidence: await fn() }; }
    catch (error) { results[name] = { status: "fail", reason: error.message }; }
    record(name, results[name]);
  };
  const interrupt = () => {
    for (const child of children.toReversed()) void child.stop();
    process.exit(1);
  };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    const ctx = await setup(home, children);
    const { app, env, bus, project, frames } = ctx;
    let paneFailure;
    try { Object.assign(ctx, await privatePane(env, bus, project, children)); }
    catch (error) { paneFailure = error; }
    const state = join(home, "Library/Application Support/com.trantor.desktop/.window-state.json");
    mkdirSync(dirname(state), { recursive: true });
    let candidate;
    for (const name of ["window-prev", "window-fullscreen"]) {
      if (candidate) await candidate.stop();
      await check(name, async () => {
        const fixture = windowFixture(frames().displays[0], name === "window-fullscreen");
        json(state, fixture);
        candidate = childProcess(binary, [], { cwd: home, env });
        children.push(candidate);
        await until("candidate app socket", async () => {
          candidate.pid();
          return (await app("app_read")).screen;
        }, 30000);
        await sleep(750);
        return restored(frames(String(candidate.pid())), fixture, JSON.parse(read(state)));
      });
    }
    ctx.frames = () => frames(String(candidate.pid()));
    await check("terminal", async () => {
      if (paneFailure) throw paneFailure;
      return terminal(ctx);
    });
    for (const mode of ["Wide", "Side"]) {
      await check(`browser-${mode.toLowerCase()}`, async () => {
        await workspace(app);
        return browser(ctx, mode);
      });
    }
    const inPane = async (name, run) => {
      try {
        if (paneFailure) throw paneFailure;
        return await run();
      } catch (error) {
        if (!ctx.readPane) throw error;
        const file = join(home, `failed-pane-${name}.txt`);
        writeFileSync(file, ctx.readPane(), { mode: 0o600 });
        throw new Error(`${error.message} (pane captured at ${file})`);
      }
    };
    await check("chat-answer", () => inPane("chat-answer", async () => {
      await app("app_navigate", { screen: "dashboard" });
      return chat(ctx);
    }));
    await check("chat-own-words", () => inPane("chat-own-words", () => ownWords(ctx, results["chat-answer"].evidence?.session)));
    await check("phone-answer-late", () => inPane("phone-answer-late", () => phoneAnswerLate(ctx, results["chat-answer"].evidence?.session)));
  } catch (error) {
    for (const name of CHECKS) {
      if (!results[name]) await check(name, () => { throw error; });
    }
  } finally {
    for (const child of children.reverse()) await child.stop();
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
  const green = CHECKS.every(name => results[name]?.status === "pass");
  if (green) rmSync(home, { recursive: true, force: true });
  else console.error(`Drill evidence retained at ${home}`);
}

export async function runMacDrill() {
  if (process.platform !== "darwin") throw new Error("The desktop release drill requires macOS");
  const app = process.env.TRANTOR_DRILL_APP || "/Applications/Trantor.app";
  const report = await runReported({ app, exercise });
  for (const [name, row] of Object.entries(report.checks)) console.log(row.status, name, row.reason ?? "");
  if (report.error) console.error(report.error);
  console.log(`Report: ${reportPath(process.cwd())}`);
  process.exitCode = report.completedAt && CHECKS.every(name => report.checks[name].status === "pass") ? 0 : 1;
}
