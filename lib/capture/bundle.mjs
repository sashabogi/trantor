import { readFileSync, readdirSync, lstatSync } from "node:fs";
import { join, relative, isAbsolute } from "node:path";
import { createHash } from "node:crypto";
import { parse } from "yaml";
import Ajv from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const bundleSchema = JSON.parse(readFileSync(new URL("./schemas/bundle.v1.json", import.meta.url), "utf8"));
const ticketSchema = JSON.parse(readFileSync(new URL("./schemas/ticket.v1.json", import.meta.url), "utf8"));
const ajv = new Ajv({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema(bundleSchema);
ajv.addSchema(ticketSchema);

export function validateCapture(value, definition) {
  const ref = definition === "ticket" ? ticketSchema.$id : `${bundleSchema.$id}#/$defs/${definition}`;
  if (!ajv.validate(ref, value)) throw new Error(`${definition}: ${ajv.errorsText()}`);
  return value;
}

export function regularFile(root, name) {
  const path = join(root, name);
  const rel = relative(root, path);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith("../")) throw new Error(`Unsafe bundle path: ${name}`);
  let current = root;
  for (const part of rel.split("/")) {
    current = join(current, part);
    if (lstatSync(current).isSymbolicLink()) throw new Error(`Symlink in bundle: ${name}`);
  }
  if (!lstatSync(path).isFile()) throw new Error(`Not a regular bundle file: ${name}`);
  return path;
}

function read(root, name) { return readFileSync(regularFile(root, name), "utf8"); }
function lines(root, name, definition) {
  return read(root, name).split(/\r?\n/).filter(line => line.trim()).map(line => validateCapture(JSON.parse(line), definition));
}

export function readBundle(source) {
  const session = validateCapture(JSON.parse(read(source, "session.json")), "session");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(session.id)) throw new Error("Unsafe session id");
  const timeline = lines(source, "timeline.jsonl", "event");
  const transcript = lines(source, "transcript.jsonl", "transcriptSegment");
  const deleted = new Set(timeline.filter(event => event.kind === "shot_deleted").map(event => event.for));
  const deletedFiles = new Set(timeline.filter(event => event.kind === "shot" && deleted.has(event.id)).map(event => event.file));
  const shotFiles = new Set(timeline.filter(event => event.kind === "shot" && !deleted.has(event.id)).map(event => event.file));
  for (const file of shotFiles) regularFile(source, file);
  const citations = { timeline: new Set(timeline.map(event => event.id)), transcript: new Set(transcript.map(segment => segment.id)) };
  const tickets = readdirSync(join(source, "tickets")).filter(name => name.endsWith(".md")).sort().map(name => {
    const file = `tickets/${name}`;
    const text = read(source, file);
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text);
    if (!match) throw new Error(`${file}: YAML front matter required`);
    const ticket = validateCapture({ ...parse(match[1]), body: match[2] }, "ticket");
    if (!ticket.id.startsWith(`${session.id}/`) || ticket.id.split("/").length !== 2) throw new Error(`${file}: ticket id must belong to session ${session.id}`);
    for (const cite of ticket.cites) if (!citations[cite.src].has(cite.id)) throw new Error(`${file}: missing citation ${cite.id}`);
    for (const shot of ticket.shots) {
      if (deletedFiles.has(shot)) throw new Error(`${file}: deleted shot ${shot}`);
      regularFile(source, shot);
      shotFiles.add(shot);
    }
    return { ...ticket, file, text, revision: createHash("sha256").update(text).digest("hex") };
  });
  if (new Set(tickets.map(ticket => ticket.id)).size !== tickets.length) throw new Error("Duplicate ticket id");
  return { session, tickets, files: ["session.json", "timeline.jsonl", "transcript.jsonl", ...tickets.map(ticket => ticket.file), ...shotFiles] };
}
