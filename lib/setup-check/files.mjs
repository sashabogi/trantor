// oxlint-disable anti-slop/no-runtime-typeof -- SAFETY: decode untrusted settings JSON at the file boundary.
import { readFileSync, writeFileSync, mkdirSync, realpathSync, statSync, renameSync, unlinkSync, chmodSync, lstatSync, readlinkSync, symlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { dep } from '../dep.mjs';
const parser = await dep('jsonc-parser');
const { parseTree, findNodeAtLocation, modify, applyEdits } = parser.default ?? parser;

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export function readFile(path) {
  try { const target = realpathSync(path); return { path, target, bytes: readFileSync(target), mode: statSync(target).mode & 0o777 }; }
  catch (error) { if (error.code === 'ENOENT') {
    try { if (lstatSync(path).isSymbolicLink()) throw new Error('The settings symlink has no target. Nothing was changed.'); } catch (linkError) { if (linkError.code !== 'ENOENT') throw linkError; }
    return { path, target: path, bytes: null, mode: 0o600 };
  } throw error; }
}
export function atomicWrite(path, bytes, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try { writeFileSync(temp, bytes, { mode, flag: 'wx' }); chmodSync(temp, mode); renameSync(temp, path); }
  finally { try { unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
}
export function readOwnedFile(entry) {
  if(entry.kind!=='link') return readFile(entry.path);
  try {
    if(!lstatSync(entry.path).isSymbolicLink()) throw new Error('The installed link was replaced. It was left untouched.');
    return {path:entry.path,target:entry.path,bytes:Buffer.from(readlinkSync(entry.path)),mode:0o777};
  } catch(error) { if(error.code==='ENOENT') return {path:entry.path,target:entry.path,bytes:null,mode:0o777}; throw error; }
}
export function atomicLink(path,value) {
  mkdirSync(dirname(path),{recursive:true,mode:0o700}); const temp=`${path}.${randomUUID()}.tmp`;
  try {symlinkSync(value,temp);renameSync(temp,path);} finally {try{unlinkSync(temp);}catch(error){if(error.code!=='ENOENT')throw error;}}
}
export function readJson(path) {
  const file = readFile(path);
  let data; try { data = file.bytes === null ? {} : validateJson(file.bytes.toString()); } catch { throw new Error(`${path}: not valid JSON. Nothing was changed.`); }
  if (!data || Array.isArray(data) || typeof data !== 'object') throw new Error(`${path}: expected a JSON object`);
  return { ...file, data };
}

// Strict JSON remains the settings contract; jsonc-parser supplies the syntax tree and edits.
function validateJson(text) {
  const data = JSON.parse(text);
  function check(node) {
    if (node.type === 'object') {
      const keys = new Set();
      for (const property of node.children || []) {
        const key = property.children[0].value;
        if (keys.has(key)) throw new Error('Duplicate JSON keys are not safe to edit');
        keys.add(key);
      }
    }
    for (const child of node.children || []) check(child);
  }
  check(parseTree(text));
  return data;
}
export const atKey = (data, keys) => keys.reduce((v, k) => v && Object.hasOwn(v, k) ? v[k] : undefined, data);
export function jsonEdit(text, keys, next) {
  const data = validateJson(text);
  for (let n = 0; n < keys.length; n++) {
    const parent = atKey(data, keys.slice(0, n));
    if (parent === undefined) break;
    const arrayItem = n === keys.length - 1 && Number.isInteger(keys[n]) && Array.isArray(parent);
    if (!arrayItem && (!parent || typeof parent !== 'object' || Array.isArray(parent))) throw new Error('Setting parent must be a JSON object');
  }
  // Omitting formattingOptions confines changes to the selected property or array item.
  const edits = modify(text, keys, next, {});
  const parent = findNodeAtLocation(parseTree(text), keys.slice(0,-1));
  const index = keys.at(-1);
  if(next === undefined && parent?.type === 'array' && parent.children.length > 1 && index === parent.children.length - 1) {
    // Stable 3.3.1 has upstream #108: its final-array removal ends one byte early.
    // Bound the library's removal to the selected syntax node; keep all trailing whitespace.
    const selected = parent.children[index];
    edits[0].length = selected.offset + selected.length - edits[0].offset;
  }
  if(next !== undefined && parent?.type === 'object' && atKey(data,keys) === undefined && edits.length === 1 && edits[0].length === 0) {
    const last = parent.children.at(-1);
    const line = last ? text.slice(text.lastIndexOf('\n',last.offset)+1,last.offset) : null;
    if(line !== null && /^[ \t]+$/.test(line)) edits[0].content = edits[0].content.replace(/^,/,','+(text.includes('\r\n') ? '\r\n' : '\n')+line);
  }
  const result = applyEdits(text, edits);
  validateJson(result);
  return result;
}
function spliceDiff(before, after) {
  let start = 0; while (start < before.length && before[start] === after[start]) start++;
  let end = 0; while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  return { start, old: before.slice(start, before.length - end), added: after.slice(start, after.length - end) };
}
export function planEdit(edit, snapshot) {
  const file = snapshot || readFile(edit.path); const before = file.bytes?.toString() ?? '';
  let after, old; const createdParents = [];
  if (edit.kind === 'json' || edit.kind === 'rule') {
    const data = JSON.parse(before || '{}'); old = atKey(data, edit.keys);
    for(let n=1;n<edit.keys.length;n++) if(atKey(data,edit.keys.slice(0,n))===undefined) createdParents.push(edit.keys.slice(0,n));
    if (edit.kind === 'rule') {
      if (old !== undefined && !Array.isArray(old)) throw new Error('permissions.allow must be an array');
      if (old?.includes(edit.value)) return null;
      after = jsonEdit(before || '{}\n', edit.keys, [...(old || []), edit.value]);
    } else after = jsonEdit(before || '{}\n', edit.keys, edit.value);
  } else if (edit.kind === 'append') { after = before + edit.value; }
  else after = edit.value;
  const bytes = Buffer.isBuffer(after) ? after : Buffer.from(after);
  if (file.bytes?.equals(bytes)) return null;
  return { ...edit, target: file.target, mode: file.bytes ? file.mode : edit.mode ?? 0o600, before: file.bytes, after: bytes, old, createdParents,
    diff: ['file','link'].includes(edit.kind) ? null : spliceDiff(before, bytes.toString()) };
}
export function undoEdit(entry, snapshot) {
  const file = snapshot || readOwnedFile(entry); if (file.target !== entry.target) throw new Error('The file link changed since setup; left untouched.');
  if (!file.bytes) throw new Error('The file was removed since setup; left untouched.');
  const text = file.bytes.toString(); let next;
  if (digest(file.bytes) === entry.afterHash) {
    if (!entry.existed) return { file, next: null };
    if (entry.kind === 'file') next = readFileSync(entry.backup);
    else next = text.slice(0, entry.diff.start) + entry.diff.old + text.slice(entry.diff.start + entry.diff.added.length);
  } else if (entry.kind === 'json' || entry.kind === 'rule') {
    const current = atKey(JSON.parse(text), entry.keys);
    if (entry.kind === 'rule') {
      if (!Array.isArray(current) || current.filter(v => v === entry.value).length !== 1) throw new Error('You changed this setting since setup; left untouched.');
      const index = current.indexOf(entry.value);
      next = current.length === 1 && entry.old === undefined ? jsonEdit(text,entry.keys,undefined) : jsonEdit(text, [...entry.keys, index], undefined);
    } else {
      if (JSON.stringify(current) !== JSON.stringify(entry.value)) throw new Error('You changed this setting since setup; left untouched.');
      next = jsonEdit(text, entry.keys, entry.old);
    }
    for(const keys of (entry.createdParents || []).slice().reverse()) {
      const value=atKey(JSON.parse(next),keys);
      if(value && Object.keys(value).length===0) next=jsonEdit(next,keys,undefined);
    }
  } else if (entry.kind === 'append') {
    if (text.split(entry.value).length !== 2) throw new Error('You changed this block since setup; left untouched.');
    next = text.replace(entry.value, '');
  } else throw new Error('You changed this file since setup; left untouched.');
  return { file, next: next === null ? null : Buffer.from(next) };
}
