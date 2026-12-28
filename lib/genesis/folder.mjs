import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, renameSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { asString } from '../decode.mjs';
import { isProjectId, readProjectId, writeProjectId, devRootFor } from '../project.mjs';
import { inspectFolder, scanFolder, git, gitState, literalPattern, sensitivePath, takenName } from './inspect.mjs';

export function runGit(dir, args, env) {
  const r = git(dir, args, env, 0);
  if (r.status !== 0) throw new Error((r.error?.message || r.stderr || r.stdout || 'Git did not finish.').trim());
  return r.stdout.trim();
}
export function savePlan(plan) {
  const file = join(plan.gitDir, 'trantor-genesis.json');
  writeFileSync(file + '.tmp', JSON.stringify(plan.state)); renameSync(file + '.tmp', file);
}
export function extendIgnore(dir, patterns) {
  const file = join(dir, '.gitignore');
  const old = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const lines = new Set(old.split(/\r?\n/));
  const extra = [...new Set(patterns)].filter(p => !lines.has(p));
  if (extra.length) appendFileSync(file, (old && !old.endsWith('\n') ? '\n' : '') + extra.join('\n') + '\n');
}
function safeWritePaths(dir) {
  for (const path of ['.git', '.gitignore', '.trantor', '.trantor/project.json', 'CLAUDE.md', 'docs', 'docs/PRD.md']) {
    try { if (lstatSync(join(dir, path)).isSymbolicLink()) throw new Error(`Choose a folder without a symbolic link at ${path}.`); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
}
export async function prepareFolder({ name, folder, leaveOut = [], source, env = process.env, beforeCreate = async () => {} }) {
  if (!isProjectId(name)) throw new Error('Use a project name of up to 80 letters, numbers, dots, underscores or hyphens.');
  if (leaveOut.some(p => !asString(p) || /[\r\n\0]/.test(p) || p.startsWith('!'))) throw new Error('Leave out patterns must each be one positive Git ignore pattern.');
  const dir = resolve(folder);
  if (dir === '/') throw new Error('Choose a project folder, not the root folder.');
  if (dir === resolve(env.HOME || homedir())) throw new Error('Choose a project folder, not your home folder.');
  if (dir === resolve(devRootFor(env))) throw new Error('Choose one project, not the folder of projects.');
  const info = await inspectFolder(dir, { env });
  if (info.folder !== dir) return prepareFolder({ name, folder: info.folder, leaveOut, source, env, beforeCreate });
  if (info.exists && !info.isFolder) throw new Error('The chosen path is not a folder.');
  safeWritePaths(dir);
  let gitDir = join(dir, '.git');
  if (existsSync(gitDir)) gitDir = resolve(dir, runGit(dir, ['rev-parse', '--git-dir'], env));
  let state = {};
  try { state = JSON.parse(readFileSync(join(gitDir, 'trantor-genesis.json'), 'utf8')); } catch {}
  const retry = state.name === name && state.folder === dir && !state.complete;
  if (info.project && !retry) throw new Error(`This folder is already the project ${info.project}.`);
  const taken = takenName(name, dir, env);
  if (taken) throw new Error(`The project name ${taken} is taken by another folder.`);
  if (source && info.exists && !info.empty && !retry) throw new Error('Choose an empty folder for the Git address.');
  const childRepos = info.exists ? readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('.') && existsSync(join(dir, e.name, '.git'))) : [];
  if (info.git === 'none' && childRepos.length >= 2) throw new Error('Choose one project, not a folder of projects.');
  if (info.incomplete) throw new Error('The folder scan did not finish. Try again before creating its first version.');
  if (info.git !== 'ready') {
    let cwd = info.exists ? dir : dirname(dir);
    while (!existsSync(cwd) && dirname(cwd) !== cwd) cwd = dirname(cwd);
    const identity = ['user.name', 'user.email'].map(key => git(cwd, ['config', '--get', key], env).stdout?.trim());
    if (identity.some(v => !v)) throw new Error('Git needs your name and email before making the first version. Set git config --global user.name and git config --global user.email, then try again.');
  }
  await beforeCreate(retry);
  if (!info.exists) mkdirSync(dir, { recursive: true });
  if (source && !existsSync(join(dir, '.git'))) {
    runGit(dir, ['clone', '--', source, '.'], env);
    Object.assign(info, await inspectFolder(dir, { env }));
    safeWritePaths(dir);
  }
  if (!existsSync(join(dir, '.git'))) runGit(dir, ['init', '-b', 'main'], env);
  gitDir = resolve(dir, runGit(dir, ['rev-parse', '--git-dir'], env));
  if (!retry) state = { name, folder: dir, complete: false, version: gitState(dir, env) === 'ready' };
  const plan = { dir, name, env, gitDir, info, state, leaveOut };
  savePlan(plan);
  return plan;
}
export async function prepareVersion(plan) {
  if (plan.state.version) return;
  const scan = await scanFolder(plan.dir);
  if (scan.incomplete) throw new Error('The folder scan did not finish. Try again before making the first version.');
  extendIgnore(plan.dir, ['.DS_Store', ...plan.leaveOut, ...scan.sensitive.map(literalPattern), ...scan.nested.map(p => literalPattern(p) + '/')]);
  return scan;
}
export async function firstVersion(plan) {
  if (plan.state.version) return false;
  if (gitState(plan.dir, plan.env) === 'ready') {
    plan.state.version = true; savePlan(plan); return false;
  }
  const scan = await prepareVersion(plan);
  // The initial index is rebuilt so a staged password cannot bypass the ignore rules.
  if (!readProjectId(plan.dir)) writeProjectId(plan.dir, plan.name, 'trantor new');
  runGit(plan.dir, ['read-tree', '--empty'], plan.env);
  runGit(plan.dir, ['add', '--all', '--', '.'], plan.env);
  // A nested .gitignore can negate a parent rule. Remove every sensitive index entry as well.
  const excluded = runGit(plan.dir, ['ls-files', '-z'], plan.env).split('\0').filter(path => path &&
    (sensitivePath(path) || scan.nested.some(dir => path === dir || path.startsWith(dir + '/'))));
  for (let i = 0; i < excluded.length; i += 100) runGit(plan.dir, ['update-index', '--force-remove', '--', ...excluded.slice(i, i + 100)], plan.env);
  runGit(plan.dir, ['-c', 'core.hooksPath=/dev/null', 'commit', '--allow-empty', '-m', 'Start project'], plan.env);
  plan.state.version = true; savePlan(plan); return true;
}
