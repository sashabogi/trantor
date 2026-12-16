import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { readBundle, regularFile } from "./bundle.mjs";
import { lockBundle, readReceipt, writeReceipt } from "./receipt.mjs";

function copyBundle(source, checkout, bundle) {
  const capture = join(checkout, ".capture");
  const destination = join(capture, bundle.session.id);
  for (const path of [capture, destination]) {
    if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error(`Symlink destination: ${path}`);
  }
  if (resolve(source) === destination || resolve(source).startsWith(destination + "/")) throw new Error("Source bundle must be outside its destination");
  const common = execFileSync("git", ["-C", checkout, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const exclude = join(common, "info", "exclude");
  mkdirSync(dirname(exclude), { recursive: true });
  const ignored = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
  if (!ignored.split(/\r?\n/).includes(".capture/")) appendFileSync(exclude, `${ignored.endsWith("\n") || !ignored ? "" : "\n"}.capture/\n`);
  // A retry replaces the snapshot so newly dropped tickets and deleted shots cannot linger.
  rmSync(destination, { recursive: true, force: true });
  mkdirSync(destination, { recursive: true });
  for (const file of bundle.files) {
    const target = join(destination, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(regularFile(source, file), target);
  }
  return destination;
}

function result(receipt, errors, copied = false) {
  const cards = Object.entries(receipt?.tickets ?? {}).map(([id, ticket]) => ({ id, ...ticket }));
  const partial = copied || cards.length > 0 || receipt?.message.state === "done";
  return { code: errors.length ? (partial ? 2 : 1) : 0, project: receipt?.project, cards, message: receipt?.message, errors };
}

// The card numbers and the ask are what make `--status` true: a card worked without being moved reads todo.
export function handoffMessage(title, cards, destination) {
  return `Capture session ${title}: ${cards.length} cards (${cards.map(card => `#${card}`).join(", ")}), bundle at ${destination}. Assign each card to whoever works it and move it as the work goes (doing, then testing or done); the operator follows these cards from Capture.`;
}

export async function handoff({ project, source, checkout, request, sender, recipient }) {
  let receipt = null;
  let unlock = null;
  let copied = false;
  const errors = [];
  try {
    source = realpathSync(source);
    const bundle = readBundle(source);
    receipt = readReceipt(source);
    if (receipt && receipt.project !== project) throw new Error(`Bundle is bound to project ${receipt.project}; retarget refused`);
    checkout = realpathSync(checkout);
    unlock = lockBundle(source);
    receipt = readReceipt(source);
    if (receipt && receipt.project !== project) throw new Error(`Bundle is bound to project ${receipt.project}; retarget refused`);
    receipt ??= { schema: 1, project, tickets: {}, message: { state: "pending", id: null } };
    const destination = join(checkout, ".capture", bundle.session.id);
    for (const ticket of bundle.tickets) {
      if (ticket.text.length + destination.length * 2 + 200 > 256 * 1024) throw new Error(`Ticket ${ticket.id} exceeds the hub capture note limit`);
    }
    writeReceipt(source, receipt);
    copyBundle(source, checkout, bundle);
    copied = true;
    const current = new Set(bundle.tickets.map(ticket => ticket.id));
    for (const id of Object.keys(receipt.tickets)) if (!current.has(id)) errors.push(`Previously submitted ticket ${id} is missing or dropped; its card remains`);
    for (const ticket of bundle.tickets) {
      const prior = receipt.tickets[ticket.id];
      if (prior && prior.revision !== ticket.revision) { errors.push(`Ticket ${ticket.id} was edited after submission; card ${prior.card ?? "pending"} was not changed`); continue; }
      if (prior?.state === "done") continue;
      receipt.tickets[ticket.id] = { revision: ticket.revision, card: null, state: "pending" };
      writeReceipt(source, receipt);
      const drill = `Reproduce the steps; screenshots, if on this Mac, are in ${destination}.`;
      const filed = await request("/task", { project, by: sender, title: ticket.title, source: "capture", note: `capture:${ticket.id}\n${ticket.text}\n\nBundle: ${destination}\nDrill: ${drill}`, drill });
      if (!Number.isInteger(filed.task?.id)) throw new Error(`Hub did not return a card id for ${ticket.id}`);
      receipt.tickets[ticket.id] = { revision: ticket.revision, card: filed.task.id, state: "done" };
      writeReceipt(source, receipt);
    }
    if (!errors.length && receipt.message.state !== "done") {
      const to = await recipient();
      if (!to) throw new Error(`No orchestrator registered for ${project}`);
      receipt.message = { state: "pending", id: null };
      writeReceipt(source, receipt);
      const sent = await request("/send", { project, from: sender, to, key: `capture:${bundle.session.id}`, kind: "delivery", text: handoffMessage(bundle.session.title, Object.values(receipt.tickets).map(ticket => ticket.card), destination) });
      if (!Number.isInteger(sent.id)) throw new Error("Hub did not return a message id");
      receipt.message = { state: "done", id: sent.id };
      writeReceipt(source, receipt);
    }
    return result(receipt, errors, copied);
  } catch (error) {
    errors.push(error.message);
    return result(receipt, errors, copied);
  } finally { unlock?.(); }
}
