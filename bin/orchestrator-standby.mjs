#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { load, loadOrCreateInstance } from "../lib/identity.mjs";
import { sfetchJson } from "../lib/signed-fetch.mjs";
import { createStandby } from "../lib/orchestrator-standby.mjs";
import { localMachine, orchestrationPolicies, ORCHESTRATOR_RENEW_MS } from "../lib/orchestration.mjs";

const project = process.argv[2];
const hosts = orchestrationPolicies().get(project);
const host = hosts?.slice(1).find(item => item.machine === localMachine());
if (!host) throw new Error("No local standby configured for this project");
const key = load(host.session);
if (!key?.privkey || key.pubkey !== host.pubkey) throw new Error("Pre-enrolled standby identity required");
const identity = loadOrCreateInstance(key, randomUUID());
if (!identity) throw new Error("Cannot sign as standby instance");

async function request(path, payload) {
  const response = await sfetchJson(host.hub + path, { identity, method: payload ? "POST" : "GET",
    payload, redirect: "error", signal: AbortSignal.timeout(8000) });
  return { ok: response.ok, status: response.status, json: await response.json() };
}
const standby = createStandby({ host, request });
let last;
async function poll() {
  const status = await standby.tick().catch(error => error.message);
  if (status !== last) console.log(new Date().toISOString(), project, status);
  last = status;
}
setInterval(poll, ORCHESTRATOR_RENEW_MS);
await poll();
