import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { signedGet, signedPost } from "../hooks/lib/api.mjs";
import { resolveOwnerIdentity } from "./identity.mjs";
import { busDir, devRootFor, localCheckoutFor, localProjectNames, resolveHub, resolveProject } from "./project.mjs";
import { cleanLaunchEnv } from "./launch-env.mjs";
import { writeRelayStatus } from "./relay-service.mjs";
import { asString } from "./decode.mjs";

export const COMMAND_TIMEOUT_MS = 240_000;
export const ROSTER_INTERVAL_MS = 600_000;
export const POLL_INTERVAL_MS = 1500;
export const CLAIM_RENEW_INTERVAL_MS = 30_000;
const DOWN_STATES = new Set(["over_quota", "not_installed", "not_logged_in", "expired", "missing"]);

export function validSpec(value) {
  const spec = asString(value);
  if (spec === null) return false;
  const at = spec.indexOf(":");
  const agent = at < 0 ? spec : spec.slice(0, at);
  const model = at < 0 ? null : spec.slice(at + 1);
  if (!agent || agent.length > 31 || agent === "claude" || /^claude-\d+$/.test(agent)) return false;
  if (!/^[a-z][a-z0-9-]*$/.test(agent)) return false;
  return model === null || (model.length > 0 && model.length <= 80 && /^[A-Za-z0-9._/-]+$/.test(model));
}

export function crewArgv(prompt) {
  const action = asString(prompt?.action);
  if (action === null) throw new Error("Missing crew action");
  if (!["up", "down", "swap"].includes(action)) throw new Error("Invalid crew action");
  let seats = [];
  if (prompt.seats !== undefined) {
    if (!Array.isArray(prompt.seats) || prompt.seats.some(seat => asString(seat) === null)) throw new Error("Invalid crew seats");
    seats = prompt.seats;
  }
  if (seats.length > 6 || seats.some(seat => !validSpec(seat))) {
    throw new Error("Invalid crew seat spec (claude and flags are forbidden)");
  }
  const args = [action];
  if (action === "swap") {
    for (const field of ["from", "to"]) {
      const spec = asString(prompt[field]);
      if (spec === null) throw new Error("Swap requires from and to");
      if (!validSpec(spec)) throw new Error("Invalid swap seat spec (claude and flags are forbidden)");
      args.push(spec);
    }
  } else {
    if (action === "up" && !seats.length) throw new Error("Up requires at least one seat");
    args.push(...seats);
  }
  return args;
}

export function projectStartArgv(prompt, devRoot) {
  const project = asString(prompt?.project);
  if (project === null || project.length > 80 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(project)) {
    throw new Error("Invalid project name");
  }
  if (asString(prompt?.machine) === null) throw new Error("Missing target machine");
  if (prompt.permissions !== "ask") throw new Error("Phone project starts require ask permissions");
  if (prompt.existing !== undefined && prompt.existing !== true && prompt.existing !== false) throw new Error("Invalid existing flag");
  const existing = prompt.existing === true;
  if (existing && (prompt.brief !== undefined || prompt.source !== undefined)) throw new Error("Existing project starts do not accept brief or source");
  if (prompt.brief !== undefined && prompt.source !== undefined) throw new Error("Brief and source are mutually exclusive");
  const brief = prompt.brief === undefined ? "" : asString(prompt.brief);
  if (brief === null || Buffer.byteLength(brief) > 2 * 1024 * 1024) throw new Error("Invalid project brief");
  const source = prompt.source === undefined ? "" : asString(prompt.source);
  if (source === null || (prompt.source !== undefined && (!source.trim() || source.startsWith("-")))) {
    throw new Error("Invalid project source");
  }
  if (prompt.adopt !== undefined && prompt.adopt !== true && prompt.adopt !== false) throw new Error("Invalid adopt flag");
  // #17663: only the hub's own starts carry ownPermissions; without the flag open reads the saved level.
  if (existing) return { args: prompt.ownPermissions === true ? ["open", project] : ["open", project, "--permissions", "ask"], brief: "", existing: true };
  const args = ["new", project, "--dir", devRoot, "--permissions", "ask"];
  if (source) args.push("--from", source);
  if (prompt.adopt === true) args.push("--adopt");
  return { args, brief, existing: false };
}

export function outputTail(raw) {
  const chars = Array.from(String(raw));
  const clean = [];
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i];
    if (char === "\x1b") {
      const next = chars[++i];
      if (next === "[") {
        i++;
        while (i < chars.length && !(/[\x40-\x7e]/.test(chars[i]))) i++;
      } else if (["]", "P", "X", "^", "_"].includes(next)) {
        while (i < chars.length) {
          const c = chars[i++];
          if (c === "\x07") { i--; break; }
          if (c === "\x1b" && chars[i++] === "\\") { i--; break; }
        }
      } else if (next && /[\x20-\x2f]/.test(next)) {
        while (i < chars.length && !(/[\x30-\x7e]/.test(chars[i]))) i++;
      }
      continue;
    }
    if (char === "\u009b") {
      while (i < chars.length && !(/[\x40-\x7e]/.test(chars[i]))) i++;
      continue;
    }
    const code = char.codePointAt(0);
    if ((code <= 0x1f || (code >= 0x7f && code <= 0x9f)) && !["\n", "\r", "\t"].includes(char)) continue;
    clean.push(char);
  }
  return clean.slice(-2000).join("");
}

export function rosterFromProviderOutput(listRaw, statusRaw, machine) {
  let rows;
  let providers;
  try { rows = JSON.parse(listRaw); } catch (error) { throw new Error(`Crew roster: ${error.message}`); }
  try { providers = JSON.parse(statusRaw); } catch (error) { throw new Error(`Provider status: ${error.message}`); }
  if (!Array.isArray(rows)) throw new Error("Crew roster: expected an array");
  if (!Array.isArray(providers)) throw new Error("Provider status: expected an array");
  const seats = rows.flatMap(row => {
    const agent = asString(row?.agent);
    const spec = asString(row?.spec);
    if (agent === null || spec === null || !validSpec(agent) || agent.includes(":") || !validSpec(spec) || spec.split(":")[0] !== agent) return [];
    const provider = agent === "glm" ? "zai" : agent;
    const status = providers.find(item => item?.provider === provider);
    const down = DOWN_STATES.has(status?.state);
    const available = row.available === true && !down;
    const plan = asString(row.tier) ?? "";
    const reason = available ? "" : down ? (asString(status?.reason) ?? "") : "Not available on this Mac";
    return [{ agent, spec, label: agent, plan, metered: plan === "api", available, reason }];
  });
  return { machine, seats };
}

export function crewFailure(error) {
  const tail = outputTail(error);
  return { outcome: "failed", output: tail, error: tail };
}

export function runProcess(program, args, { cwd, env = process.env, timeoutMs = COMMAND_TIMEOUT_MS } = {}) {
  return new Promise(resolve => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let killTimer = null;
    const child = spawn(program, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const finish = result => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      resolve({ stdout, stderr, ...result });
    };
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", error => finish({ success: false, error: `Could not run command: ${error.message}` }));
    child.on("close", code => finish({
      success: code === 0 && !timedOut,
      error: timedOut ? `Crew command timed out after ${Math.round(timeoutMs / 1000)} seconds` : "",
    }));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 5000);
    }, timeoutMs);
    timer.unref();
    child.on("close", () => clearTimeout(timer));
  });
}

function hubError(result, path) {
  const detail = result.json?.error || result.reason || "unreachable";
  return new Error(`${path}: hub HTTP ${result.status}: ${detail}`);
}

export class CrewRelay {
  constructor(options = {}) {
    this.cwd = options.cwd || process.cwd();
    this.project = options.project || resolveProject(this.cwd);
    this.hub = options.hub || resolveHub(this.project);
    this.machine = options.machine;
    this.runCommand = options.runCommand || runProcess;
    this.checkoutFor = options.checkoutFor || (project => localCheckoutFor(project, this.cwd, this.env));
    this.resolveIdentity = options.resolveIdentity || resolveOwnerIdentity;
    this.get = options.get || signedGet;
    this.post = options.post || signedPost;
    this.log = options.log || (message => console.error(`trantor relay: ${message}`));
    this.pollMs = options.pollMs || POLL_INTERVAL_MS;
    this.renewMs = options.renewMs || CLAIM_RENEW_INTERVAL_MS;
    this.rosterMs = options.rosterMs || ROSTER_INTERVAL_MS;
    this.commandTimeoutMs = options.commandTimeoutMs || COMMAND_TIMEOUT_MS;
    this.env = options.env || process.env;
    this.bus = options.bus || busDir();
    this.pendingAcks = [];
    this.projectChains = new Map();
    this.started = false;
    this.running = false;
    this.connected = false;
    this.polling = null;
    this.rosterWork = null;
    this.rosterTimer = null;
    this.abort = new AbortController();
  }

  url(path) {
    return `${this.hub.replace(/\/+$/, "")}${path}`;
  }

  getJson(path) {
    return this.get(this.url(path), { session: this.session, project: this.project, timeoutMs: 8000 });
  }

  postJson(path, body) {
    return this.post(this.url(path), { _op: randomUUID(), ...body }, { session: this.session, project: this.project, timeoutMs: 8000 });
  }

  async start() {
    if (!this.machine) throw new Error("A machine label is required");
    const identity = await this.resolveIdentity(this.hub);
    this.session = asString(identity?.name);
    if (!this.session) throw new Error("The owner identity has no name");
    writeRelayStatus(this.bus, { pid: process.pid, machine: this.machine, session: this.session, startedAt: Date.now(), lastError: "" });
    const check = await this.getJson("/session/prompts?status=queued");
    if ([401, 403].includes(check.status)) {
      throw new Error(`Owner authentication failed for "${this.session}" on ${this.hub} (hub HTTP ${check.status}). Enroll an owner/human key on this hub or set TRANTOR_IDENTITY to an enrolled owner.`);
    }
    if (!check.ok) throw hubError(check, "/session/prompts");
    this.started = true;
    this.connected = true;
    await this.publishRoster(true);
  }

  async sampleRoster() {
    const options = { cwd: this.cwd, env: cleanLaunchEnv(this.env), timeoutMs: this.commandTimeoutMs };
    const list = await this.runCommand("trantor", ["provider", "list", "--json"], options);
    if (!list.success) throw new Error(outputTail(list.stderr || list.error) || "Crew roster command failed");
    const status = await this.runCommand("trantor", ["provider", "status", "--json"], options);
    if (!status.success) throw new Error(outputTail(status.stderr || status.error) || "Provider status command failed");
    return { ...rosterFromProviderOutput(list.stdout, status.stdout, this.machine), projects: localProjectNames(this.env) };
  }

  async publishRoster(fatalAuth = false) {
    if (this.rosterWork) return this.rosterWork;
    this.rosterWork = (async () => {
      try {
        const roster = await this.sampleRoster();
        const result = await this.postJson("/crew/roster", roster);
        if (!result.ok) {
          if (fatalAuth && [401, 403].includes(result.status)) throw hubError(result, "/crew/roster");
          throw hubError(result, "/crew/roster");
        }
        writeRelayStatus(this.bus, { pid: process.pid, machine: this.machine, session: this.session, rosterPublishedAt: Date.now(), lastError: "" });
      } catch (error) {
        writeRelayStatus(this.bus, { pid: process.pid, machine: this.machine, session: this.session, lastError: error.message });
        if (fatalAuth && /hub HTTP (401|403)/.test(error.message)) throw error;
        this.log(`roster: ${error.message}`);
      } finally {
        this.rosterWork = null;
      }
    })();
    return this.rosterWork;
  }

  async flushAcks() {
    const pending = this.pendingAcks.splice(0);
    for (const body of pending) {
      const result = await this.postJson("/session/prompt/ack", body);
      if (result.ok || result.status === 409) continue;
      this.log(`ack ${body.id}: ${hubError(result, "/session/prompt/ack").message}`);
      this.pendingAcks.push(body);
    }
  }

  async startProject(prompt) {
    let parsed;
    const devRoot = devRootFor(this.env);
    try {
      if (prompt.machine !== this.machine) throw new Error("Project start is addressed to another machine");
      parsed = projectStartArgv(prompt, devRoot);
    } catch (error) { return crewFailure(error.message); }
    let briefDir = "";
    const env = { ...cleanLaunchEnv(this.env), RELAY_PROJECT: prompt.project, RELAY_URL: this.hub };
    const options = { cwd: this.cwd, env, timeoutMs: this.commandTimeoutMs };
    try {
      let cwd = join(devRoot, prompt.project);
      let createdOutput = "";
      if (parsed.existing) {
        cwd = this.checkoutFor(prompt.project);
        if (!cwd) return crewFailure(`Project ${prompt.project} is not registered on this machine`);
      } else {
        const args = [...parsed.args];
        if (parsed.brief) {
          briefDir = mkdtempSync(join(tmpdir(), "trantor-project-start-"));
          const briefFile = join(briefDir, "brief.md");
          writeFileSync(briefFile, parsed.brief, "utf8");
          args.push("--brief", briefFile);
        }
        const created = await this.runCommand("trantor", args, options);
        if (created.error) return crewFailure(created.error);
        createdOutput = `${created.stdout || ""}${created.stderr || ""}`;
        if (!created.success) {
          const output = outputTail(createdOutput);
          return { outcome: "failed", output, error: output || "Project creation failed" };
        }
      }
      const opened = await this.runCommand("trantor", parsed.existing ? parsed.args : ["open", prompt.project], { ...options, cwd });
      const output = outputTail(`${createdOutput}${opened.stdout || ""}${opened.stderr || ""}`);
      if (opened.error) return { outcome: "failed", output, error: opened.error };
      if (opened.success) return { outcome: "done", output, error: null };
      return { outcome: "failed", output, error: output || "Project open failed" };
    } catch (error) {
      return crewFailure(`Could not run command: ${error.message}`);
    } finally {
      if (briefDir) rmSync(briefDir, { recursive: true, force: true });
    }
  }

  async execute(prompt) {
    if (prompt?.action === "start") return this.startProject(prompt);
    let args;
    try { args = crewArgv(prompt); } catch (error) { return crewFailure(error.message); }
    let cwd;
    let result;
    try {
      cwd = this.checkoutFor(prompt.project);
      if (!cwd) return crewFailure(`Can't find project ${prompt.project}'s checkout on this machine`);
      result = await this.runCommand("trantor", args, {
        cwd,
        env: { ...cleanLaunchEnv(this.env), TRANTOR_SWAP_HERE: "1", RELAY_PROJECT: prompt.project, RELAY_URL: this.hub },
        timeoutMs: this.commandTimeoutMs,
      });
    } catch (error) {
      return crewFailure(`Could not run command: ${error.message}`);
    }
    if (result.error) return crewFailure(result.error);
    const output = outputTail(`${result.stdout || ""}${result.stderr || ""}`);
    if (result.success) return { outcome: "done", output, error: null };
    return { outcome: "failed", output, error: output || "Crew command failed" };
  }

  async executeWithRenewal(prompt) {
    let renewing = null;
    let stopped = false;
    const timer = setInterval(() => {
      if (renewing || stopped) return;
      renewing = this.postJson("/session/prompt/claim", {
        id: prompt.id, host: this.session, machine: this.machine, project: prompt.project, renew: true,
      }).then(result => {
        if (result.status === 409) {
          stopped = true;
          clearInterval(timer);
          this.log(`claim ${prompt.id} was lost after execution started; waiting for the command result`);
        } else if (!result.ok) {
          this.log(`claim ${prompt.id} renewal: ${hubError(result, "/session/prompt/claim").message}`);
        }
      }).finally(() => { renewing = null; });
    }, this.renewMs);
    timer.unref();
    try {
      return await this.execute(prompt);
    } finally {
      stopped = true;
      clearInterval(timer);
      if (renewing) await renewing;
    }
  }

  async processPrompt(queued) {
    const claim = await this.postJson("/session/prompt/claim", {
      id: queued.id, host: this.session, machine: this.machine, project: queued.project,
    });
    if (claim.status === 409) return;
    if (!claim.ok) {
      this.log(`claim ${queued.id}: ${hubError(claim, "/session/prompt/claim").message}`);
      return;
    }
    const prompt = claim.json?.prompt;
    const valid = prompt && prompt.id === queued.id && prompt.project === queued.project
      && prompt.kind === "crew" && prompt.machine === this.machine;
    const result = valid
      ? await this.executeWithRenewal(prompt)
      : crewFailure("Hub claim returned an invalid prompt; nothing was executed.");
    const ack = {
      id: queued.id, host: this.session, machine: this.machine, project: queued.project,
      outcome: result.outcome, output: result.output || "", error: result.error || "",
    };
    this.pendingAcks.push(ack);
    await this.flushAcks();
  }

  async poll() {
    await this.flushAcks();
    const result = await this.getJson("/session/prompts?status=queued");
    if (!result.ok) {
      this.connected = false;
      this.log(hubError(result, "/session/prompts").message);
      return;
    }
    if (!this.connected) {
      this.connected = true;
      void this.publishRoster();
    }
    const prompts = (Array.isArray(result.json?.prompts) ? result.json.prompts : [])
      .filter(prompt => prompt?.kind === "crew" && prompt.machine === this.machine);
    for (const prompt of prompts) {
      const previous = this.projectChains.get(prompt.project) || Promise.resolve();
      const next = previous.then(() => this.processPrompt(prompt)).catch(error => this.log(`prompt ${prompt.id}: ${error.message}`));
      this.projectChains.set(prompt.project, next);
    }
    const projects = [...new Set(prompts.map(prompt => prompt.project))];
    await Promise.all(projects.map(project => this.projectChains.get(project)));
  }

  async tick() {
    if (this.polling) return this.polling;
    this.polling = this.poll().finally(() => { this.polling = null; });
    return this.polling;
  }

  async run() {
    await this.start();
    this.running = true;
    this.rosterTimer = setInterval(() => { void this.publishRoster(); }, this.rosterMs);
    try {
      while (this.running) {
        await this.tick();
        await sleep(this.pollMs, undefined, { signal: this.abort.signal }).catch(() => {});
      }
    } finally {
      clearInterval(this.rosterTimer);
      this.running = false;
    }
  }

  async stop() {
    this.running = false;
    clearInterval(this.rosterTimer);
    this.abort.abort();
    if (this.polling) await this.polling;
    if (this.rosterWork) await this.rosterWork;
  }
}
