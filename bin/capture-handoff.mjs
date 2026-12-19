#!/usr/bin/env node
import { Worker, isMainThread } from "node:worker_threads";
import { parseArgs } from "node:util";
import { readFileSync, realpathSync } from "node:fs";
import { checkoutFor, hostId, localProjectNames, resolveHub } from "../lib/project.mjs";
import { registeredOrchestrator } from "../lib/orchestrator-target.mjs";
import { sfetchJson } from "../lib/signed-fetch.mjs";
import { humanCandidates, load, resolveOwnerIdentity, resolveProjectSigner } from "../lib/identity.mjs";
import { readBundle } from "../lib/capture/bundle.mjs";
import { handoff, handoffIntake } from "../lib/capture/handoff.mjs";
import { hubClient, intakeHub } from "../lib/capture/hub-client.mjs";
import { captureStatus, captureStatuses } from "../lib/capture/status.mjs";

const args = process.argv.slice(2);
const json = args.includes("--json");
const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const USAGE = "Usage: trantor capture-handoff <project> <bundle-path> --json | --unassigned <bundle-path> --json | --status <bundle-path> [<bundle-path> ...] --json | (--ask | --reply) <bundle-path> <ticket-id> --text-file <path> --by <name> --key <uuid> --json | --roster <file> --json | --requests --json | --answer-request <card> --text-file <path> --by <name> --key <uuid> --json | --redirect-request <card> --to <person-id> --text-file <path> --by <name> --key <uuid> --json | --list --json | --version --json";
const projects = () => localProjectNames().map(id => ({ id, checkout: checkoutFor(id) })).filter(project => project.checkout);
// Keep the deadline outside synchronous identity/keychain work as well as network reads.
if (isMainThread && args.includes("--status")) {
  const timer = setTimeout(() => {
    console.log(JSON.stringify({ code: 1, cards: [], errors: ["capture-handoff --status timed out after 20 seconds"] }));
    process.exit(1);
  }, 20000);
  const worker = new Worker(new URL(import.meta.url), { argv: args });
  worker.on("error", error => {
    console.log(JSON.stringify({ code: 1, cards: [], errors: [error.message] }));
    process.exitCode = 1;
  });
  worker.on("exit", code => { clearTimeout(timer); process.exitCode = code || process.exitCode || 0; });
} else {
let output;
try {
  const { values, positionals: positional } = parseArgs({ args, allowPositionals: true, options: {
    json: { type: "boolean" }, version: { type: "boolean" }, list: { type: "boolean" }, unassigned: { type: "boolean" },
    status: { type: "boolean" }, reply: { type: "boolean" }, ask: { type: "boolean" }, "text-file": { type: "string" }, by: { type: "string" }, key: { type: "string" },
    roster: { type: "string" }, requests: { type: "boolean" }, "answer-request": { type: "string" }, "redirect-request": { type: "string" }, to: { type: "string" },
  } });
  const redirect = values["redirect-request"] !== undefined;
  if (redirect ? !values.to : values.to !== undefined) throw new Error(USAGE);
  const personMode = values.roster !== undefined || values.requests || values["answer-request"] !== undefined || redirect;
  const conversation = values.ask || values.reply || values["answer-request"] !== undefined || redirect;
  if (conversation) {
    if ((values.ask && values.reply) || values.status || values.unassigned || !values["text-file"] || !values.by || !values.key) throw new Error(USAGE);
  } else if (values["text-file"] !== undefined || values.by !== undefined || values.key !== undefined) throw new Error(USAGE);
  if (personMode) {
    if ([values.roster !== undefined, !!values.requests, values["answer-request"] !== undefined, redirect].filter(Boolean).length !== 1 ||
        positional.length || values.ask || values.reply || values.status || values.list || values.version || values.unassigned) throw new Error(USAGE);
    const hub = intakeHub();
    const client = await hubClient(hub, () => resolveOwnerIdentity(hub));
    if (values.roster !== undefined) output = await client.request("/people", JSON.parse(readFileSync(values.roster, "utf8")));
    else if (values.requests) output = await client.request("/requests");
    else if (redirect) {
      const card = Number(values["redirect-request"]);
      const { task } = await client.request(`/card?id=${card}`);
      if (!task || (task.kind !== "request" && task.source !== "capture")) throw new Error(`Unknown request or Capture card ${card}`);
      const status = await client.request(`/capture/status?project=${encodeURIComponent(task.project)}&cards=${card}`);
      const question = status.cards.find(row => row.id === card)?.open_question ?? null;
      const result = await client.request("/requests/redirect", { card, project: task.project, from: client.sender,
        to: values.to, text: readFileSync(values["text-file"], "utf8"), by: values.by, key: values.key, re: question });
      output = result.request;
    }
    else {
      const card = Number(values["answer-request"]);
      const path = `/requests?card=${card}`;
      const rows = await client.request(path);
      const task = rows.requests.find(row => row.id === card);
      if (!task || task.kind !== "request") throw new Error(`Unknown request ${card}`);
      await client.request("/requests/answer", { card, project: task.project, from: client.sender,
        text: readFileSync(values["text-file"], "utf8"), by: values.by, key: values.key, re: task.open_question });
      const updated = await client.request(path);
      output = updated.requests.find(row => row.id === card);
      if (!output) throw new Error("Answer sent but the request is missing from the refreshed list");
    }
  }
  else if (values.status || conversation) {
    if ((conversation ? positional.length !== 2 : positional.length < 1) || values.version || values.list) throw new Error(USAGE);
    // The operator's own key first: it reads every project they handed off to, where a crew
    // seat's key is scoped to its own project and the hub answers 403 for the rest.
    const signers = [...humanCandidates().map(name => load(name)).filter(Boolean).map(identity => ({ identity, name: identity.name })),
      ...(process.env.RELAY_SESSION ? [{ identity: null, name: process.env.RELAY_SESSION }] : [])];
    if (!signers.length) throw new Error("No identity to sign the hub read with; enroll a human key or set RELAY_SESSION");
    let projectHub;
    const request = async path => {
      const project = new URLSearchParams(path.slice(path.indexOf("?") + 1)).get("project");
      // The intake belongs to no project, so it is read from the machine's default hub.
      if (project) projectHub = resolveHub(project).replace(/\/+$/, "");
      const hub = path.startsWith("/intake") ? intakeHub() : projectHub;
      let refusal = "";
      const candidates = [...signers];
      while (candidates.length) {
        const response = await sfetchJson(`${hub}${path}`, { method: "GET", ...candidates[0], signal: AbortSignal.timeout(15000) });
        const body = await response.json().catch(() => ({}));
        if (response.status !== 401 && response.status !== 403) {
          if (!response.ok && response.status !== 404) throw new Error(body.error || `Hub HTTP ${response.status}`);
          return { status: response.status, body };
        }
        refusal = `${candidates[0].name}: ${response.status} ${body.error || ""}`.trim();
        candidates.shift();
      }
      throw new Error(`Hub refused the read (${refusal})`);
    };
    const bundle = realpathSync(positional[0]);
    const status = values.status && positional.length > 1
      ? await captureStatuses({ bundles: positional.map(path => realpathSync(path)), request, sessions: positional })
      : await captureStatus({ bundle, request });
    if (conversation) {
      const ticket = status.tickets.find(entry => entry.id === positional[1]);
      if (!ticket) throw new Error(`Unknown ticket ${positional[1]}`);
      const project = ticket.project ?? status.project;
      if (!project || !ticket.card) throw new Error(values.ask ? "Ticket has no project card" : "No open question on this ticket");
      const hub = resolveHub(project).replace(/\/+$/, "");
      const client = await hubClient(hub, () => resolveProjectSigner(hub, project));
      const message = { project, card: ticket.card, from: client.sender,
        text: readFileSync(values["text-file"], "utf8"), by: values.by, key: values.key };
      if (values.reply) message.re = ticket.open_question;
      await client.request(values.ask ? "/capture/ask" : "/capture/reply", message);
      const updated = await captureStatus({ bundle, request });
      output = updated.tickets.find(entry => entry.id === ticket.id);
      if (!output) throw new Error("Message sent but the ticket is missing from the refreshed receipt");
    } else output = status;
  }
  else if (values.version && !values.list && positional.length === 0) output = { version, bundle_schemas: [1], ticket_schemas: [1], unassigned: true };
  else if (values.list && !values.version && positional.length === 0) output = projects();
  else if (values.unassigned) {
    if (positional.length !== 1 || values.version || values.list) throw new Error(USAGE);
    const [source] = positional;
    readBundle(realpathSync(source));
    const hub = intakeHub();
    const { request, sender } = await hubClient(hub, () => resolveOwnerIdentity(hub));
    output = await handoffIntake({ source, request, sender, machine: hostId() });
    process.exitCode = output.code;
  } else {
    if (positional.length !== 2 || values.version || values.list) throw new Error(USAGE);
    const [project, source] = positional;
    const checkout = projects().find(entry => entry.id === project)?.checkout;
    if (!checkout) throw new Error(`No local checkout for project ${project}`);
    readBundle(realpathSync(source));
    const hub = resolveHub(project).replace(/\/+$/, "");
    const { request, sender } = await hubClient(hub, () => resolveProjectSigner(hub, project));
    output = await handoff({ project, source, checkout, request, sender, machine: hostId(),
      recipient: async () => registeredOrchestrator((await request(`/peers?project=${encodeURIComponent(project)}`)).peers, { project }),
    });
    process.exitCode = output.code;
  }
} catch (error) {
  output = { code: 1, cards: [], errors: [error.message] };
  process.exitCode = 1;
}
console.log(json ? JSON.stringify(output) : JSON.stringify(output, null, 2));
}
