// crew-windows.txt: which pane holds which seat. Every writer goes through changeCrewText or changeRows (#17989).
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { withFileLock } from "./file-lock.mjs";

export function parseRow(line) {
  const fields = line.split("\t");
  if (fields.length >= 4) return { project: fields[0], kind: fields[1], persona: fields[2], agent: fields[4] || fields[2], model: fields[5] || "", handle: fields[3] };
  return { project: "", kind: "win", persona: fields[0], model: "", agent: fields[0] || "", handle: fields[1] || "" };
}

const formatRow = row => [row.project, row.kind, row.persona || row.agent, row.handle,
  ...((row.persona && row.persona !== row.agent) || row.model ? [row.agent, row.model || ""] : [])].join("\t");

const textOf = path => (existsSync(path) ? readFileSync(path, "utf8") : "");
export const rowsIn = path => textOf(path).split("\n").filter(Boolean).map(parseRow);

/** Reads, changes and writes under one lock. change gets the text and returns the new one, or null to leave it. */
export function changeCrewText(path, change, { keepEmpty = true } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  return withFileLock(path, () => {
    const before = textOf(path), next = change(before);
    if (next === null || next === before) return;
    if (!next && !keepEmpty) { try { unlinkSync(path); } catch { /* there was none */ } return; }
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, next);
    renameSync(temporary, path);
  });
}

/** The same for rows. change must decide from the rows it is given, never from ones read before. */
export const changeRows = (path, change) => changeCrewText(path, text => {
  const next = change(text.split("\n").filter(Boolean).map(parseRow));
  return next && (next.length ? `${next.map(formatRow).join("\n")}\n` : "");
}, { keepEmpty: false });
