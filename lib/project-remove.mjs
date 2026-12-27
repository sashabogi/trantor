// #17622: local project retirement preserves hub history and recoverable files.
import { removeHistory } from './history/index.mjs';
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, copyFileSync, statSync, realpathSync, lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { join, resolve, sep, basename, dirname } from 'node:path';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { busDirFor, checkoutFor, devRootFor, isProjectId, nonSeatReason, DEFAULT_HUB_URL } from './project.mjs';
import { asRecord, asString } from './decode.mjs';
import { changeCrewText } from './crew-rows.mjs';
import { sfetch } from './signed-fetch.mjs';
import { loadIdentity, sessionContext } from '../hooks/lib/api.mjs';

const FILES = ['config.json', 'autonomy.json', 'crew-windows.txt', 'orch-sessions.txt'];
const MAPS = ['hubs', 'projectLens', 'rightPanel', 'projectFolders', 'projects', 'seats', 'diskProjects'];
const LISTS = ['codeModeProjects', 'resumeOnRestore', 'restorePrompted', 'frozenProjects'];
function object(value, label) {
  if (!asRecord(value) || Array.isArray(value)) throw new Error(`Invalid ${label}; refusing removal`);
  return value;
}
function json(text, label) { return object(JSON.parse(text || '{}'), label); }
function inside(child, parent) { return child === parent || child.startsWith(parent + sep); }
function physical(path) { return existsSync(path) ? realpathSync(path) : resolve(path); }

function checkFolder(folder, project, config, env, list) {
  if (lstatSync(folder).isSymbolicLink()) throw new Error('Refusing a symlink project folder');
  // A Mac disk ignores case: "Notes" would open "notes", another project whose sessions were never checked.
  if (!list(dirname(folder)).includes(basename(folder))) throw new Error(`No folder is named exactly ${basename(folder)}`);
  const actual = physical(folder);
  for (const protectedPath of [env.HOME || homedir(), busDirFor(env), devRootFor(env), process.cwd()]) {
    if (inside(physical(protectedPath), actual)) throw new Error(`Refusing to move protected folder ${folder}`);
  }
  const reason = nonSeatReason(folder, {});
  if (reason) throw new Error(`Refusing to move ${folder}: it is ${reason}`);
  const others = [...Object.entries(config.projectFolders || {}), ...Object.entries(config.seats || {}).map(([name, seat]) => [name, asRecord(seat)?.dir ?? seat])];
  for (const [name, other] of others) {
    if (name !== project && asString(other) && inside(physical(other), actual)) throw new Error(`Folder also contains project ${name}`);
  }
}

export function removalPlan(project, env = process.env, list = readdirSync) {
  if (!isProjectId(project)) throw new Error('A valid project name is required');
  const bus = busDirFor(env), home = env.HOME || homedir();
  const files = FILES.map(name => {
    const path = join(bus, name);
    return { name, path, before: existsSync(path) ? readFileSync(path, 'utf8') : null };
  });
  const config = json(files[0].before, 'config.json');
  const autonomy = json(files[1].before, 'autonomy.json');
  const folder = checkoutFor(project, env);
  if (folder) checkFolder(folder, project, config, env, list);
  let known = Boolean(folder);
  for (const key of MAPS) {
    if (config[key] === undefined) continue;
    object(config[key], key);
    known ||= Object.hasOwn(config[key], project);
    delete config[key][project];
  }
  for (const key of LISTS) {
    if (config[key] === undefined) continue;
    if (!Array.isArray(config[key])) throw new Error(`Invalid ${key}`);
    known ||= config[key].includes(project);
    config[key] = config[key].filter(p => p !== project);
  }
  if (autonomy.projects !== undefined) {
    object(autonomy.projects, 'autonomy.projects');
    known ||= Object.hasOwn(autonomy.projects, project);
    delete autonomy.projects[project];
  }
  files[0].after = JSON.stringify(config, null, 2) + '\n';
  files[1].after = JSON.stringify(autonomy, null, 2) + '\n';
  for (const file of files.slice(2)) {
    const rows = (file.before || '').split('\n');
    known ||= rows.some(row => row.split('\t')[0] === project);
    file.after = rows.filter(row => row.split('\t')[0] !== project).join('\n');
  }
  if (!known) throw new Error(`Unknown project: ${project}`);
  const original = json(files[0].before, 'config.json');
  const rows = (files[2].before || '').split('\n').map(row => row.split('\t')).filter(row => row[0] === project);
  return { project, bus, home, folder, files, rows,
    hub: env.RELAY_URL || original.hubs?.[project] || original.url || DEFAULT_HUB_URL };
}

function herdr(args, env) {
  return execFileSync('herdr', args, { env, encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] });
}
function listing(args, key, env) {
  const data = JSON.parse(herdr(args, env));
  const items = Array.isArray(data) ? data : data[key] || data.result?.[key];
  if (!Array.isArray(items)) throw new Error(`Cannot verify herdr ${key}`);
  return items;
}
async function idleWorkspaces(plan, env) {
  const response = await sfetch(`${plan.hub.replace(/\/+$/, '')}/peers?project=${encodeURIComponent(plan.project)}`,
    { signal: AbortSignal.timeout(10000) }, loadIdentity(sessionContext().session));
  if (!response.ok) throw new Error(`Cannot verify live sessions: hub returned ${response.status}`);
  const data = await response.json();
  if (!Array.isArray(data.peers) || data.peers.some(p => ![true, false].includes(p.online))) throw new Error('Cannot verify live sessions: malformed peer list');
  if (data.peers.some(p => p.online)) throw new Error('Project has a live session; stop it before removal');
  let workspaces;
  try { workspaces = listing(['workspace', 'list'], 'workspaces', env); }
  catch (error) {
    if (error.code === 'ENOENT' && !plan.rows.length) return [];
    throw new Error(`Cannot verify project workspaces: ${error.message}`);
  }
  const recorded = new Set(plan.rows.filter(row => row[1] === 'herdrws').map(row => row[3]));
  const selected = workspaces.filter(w => [w.label, w.name, w.custom_title].includes(`trantor:${plan.project}`));
  for (const workspace of workspaces) {
    const id = workspace.workspace_id || workspace.id;
    if (recorded.has(id) && !selected.includes(workspace)) throw new Error(`Workspace ${id} no longer belongs to ${plan.project}`);
  }
  const ids = selected.map(w => w.workspace_id || w.id);
  const own = [env.HERDR_WORKSPACE_ID, env.HERDR_PANE_ID?.split(':')[0]].filter(Boolean);
  if (ids.some(id => !id || own.includes(id))) throw new Error('Refusing to close the workspace hosting this process');
  if (ids.length || plan.rows.length || plan.folder) {
    const agents = listing(['agent', 'list'], 'agents', env);
    const panes = new Set(plan.rows.filter(row => row[1] !== 'herdrws').map(row => row[3]));
    if (agents.some(a => ids.includes(a.workspace_id) || ids.includes(a.pane_id?.split(':')[0]) || panes.has(a.pane_id)
      || (plan.folder && asString(a.cwd) && inside(physical(a.cwd), physical(plan.folder))))) {
      throw new Error('Project has a live session in herdr; stop it before removal');
    }
  }
  return ids;
}

function unchanged(plan) {
  for (const file of plan.files) {
    const now = existsSync(file.path) ? readFileSync(file.path, 'utf8') : null;
    if (now !== file.before) throw new Error(`${file.name} changed during removal; retry`);
  }
}
function replace(file, text, expected) {
  if (file.name !== 'crew-windows.txt') return swapIn(file, text);
  // Other commands write this one all the time: look and write in one step.
  changeCrewText(file.path, now => {
    if (now !== expected) throw new Error(`${file.name} changed during removal; retry`);
    return text;
  });
}
function swapIn(file, text) {
  const temp = `${file.path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, text, { mode: statSync(file.path).mode & 0o777, flag: 'wx' });
    renameSync(temp, file.path);
  } finally { if (existsSync(temp)) unlinkSync(temp); }
}
function trashTarget(plan, platform) {
  const root = platform === 'darwin' ? join(plan.home, '.Trash') : join(plan.home, '.local/share/Trash');
  const files = platform === 'darwin' ? root : join(root, 'files');
  mkdirSync(files, { recursive: true, mode: 0o700 });
  const name = `${basename(plan.folder)}-${randomUUID()}`;
  const target = join(files, name);
  if (statSync(plan.folder).dev !== statSync(files).dev) throw new Error('Project and Trash are on different filesystems; refusing to delete or copy the folder');
  let info;
  if (platform !== 'darwin') {
    mkdirSync(join(root, 'info'), { recursive: true, mode: 0o700 });
    info = join(root, 'info', `${name}.trashinfo`);
  }
  return { target, info };
}

export async function removeProject(args, { env = process.env, platform = process.platform } = {}) {
  const [project, ...options] = args;
  if (!project || options.some(a => a !== '--yes')) throw new Error('usage: trantor project remove <name> [--yes]');
  if (!['linux', 'darwin'].includes(platform)) throw new Error('Project Trash is supported on Linux and macOS');
  const plan = removalPlan(project, env);
  const workspaces = await idleWorkspaces(plan, env);
  console.log(`Remove local entries for ${project} from ${FILES.join(', ')}.`);
  console.log(`Close herdr workspaces: ${workspaces.join(', ') || '(none)'}.`);
  console.log(plan.folder ? `Move ${plan.folder} to system Trash.` : 'Project folder is missing; remove stale entries only.');
  const worktrees = join(plan.bus, 'worktrees', project);
  if (plan.folder && existsSync(worktrees)) console.log(`Seat worktrees stay in ${worktrees}. Git in them works again only if the folder comes back from the Trash.`);
  console.log('Hub data is preserved. Original local files will be backed up.');
  if (!options.includes('--yes')) {
    const reader = createInterface({ input: process.stdin, output: process.stdout });
    let answer;
    try {
      answer = await new Promise((settle, fail) => {
        reader.once('close', () => settle(''));
        reader.question('Remove this project? [y/N] ').then(settle, fail);
      });
    }
    finally { reader.close(); }
    if (!['y', 'yes'].includes(answer.trim().toLowerCase())) { console.log('Cancelled.'); return; }
  }
  const current = await idleWorkspaces(plan, env);
  if (JSON.stringify(current) !== JSON.stringify(workspaces)) throw new Error('Workspaces changed during confirmation; retry');
  unchanged(plan);
  const trash = plan.folder ? trashTarget(plan, platform) : null;
  const backup = join(plan.bus, `project-remove-backup-${project}-${randomUUID()}`);
  mkdirSync(backup, { mode: 0o700 });
  for (const file of plan.files) if (file.before !== null) copyFileSync(file.path, join(backup, file.name));
  writeFileSync(join(backup, 'removal.json'), JSON.stringify({ project, folder: plan.folder, trash: trash?.target, workspaces }, null, 2));
  console.log(`Backup: ${backup}`);
  for (const id of workspaces) herdr(['workspace', 'close', id], env);
  unchanged(plan);
  const written = [];
  let moved = false;
  try {
    if (trash) {
      if (trash.info) writeFileSync(trash.info, `[Trash Info]\nPath=${encodeURI(resolve(plan.folder))}\nDeletionDate=${new Date().toISOString().slice(0, 19)}\n`, { mode: 0o600, flag: 'wx' });
      renameSync(plan.folder, trash.target); moved = true;
    }
    for (const file of plan.files) {
      if (file.before === null) continue;
      replace(file, file.after, file.before); written.push(file);
    }
  } catch (error) {
    if (moved) renameSync(trash.target, plan.folder);
    for (const file of written.reverse()) replace(file, file.before, file.after);
    if (trash?.info && existsSync(trash.info)) unlinkSync(trash.info);
    throw new Error(`Removal failed; backup at ${backup}: ${error.message}`);
  }
  await removeHistory(project, env);
  console.log(`Removed ${project}.${trash ? ` Trash: ${trash.target}` : ''}`);
}
