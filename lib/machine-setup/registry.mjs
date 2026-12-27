import { PREFIX } from './scripts.mjs';
// The remote process checks commits rather than counting a directory or an empty .git as a copy.
export const copyProbe = `
const { spawnSync } = require('node:child_process');
function hasCopy(folder) {
  if (!folder || !fs.existsSync(path.join(folder, '.git'))) return false;
  return spawnSync('git', ['-C', folder, 'rev-parse', '--verify', 'HEAD'], {stdio:'ignore', timeout:5000}).status === 0;
}
// Only proof that nothing arrived may take a project off the list: a Git that hangs proves nothing.
function lacksCopy(folder) {
  if (!folder || !fs.existsSync(path.join(folder, '.git'))) return true;
  const { status } = spawnSync('git', ['-C', folder, 'rev-parse', '--verify', 'HEAD'], {stdio:'ignore', timeout:5000});
  return status !== null && status !== 0;
}
`;
export function cleanupProjectsScript(plans) {
  return `${PREFIX}
node <<'JS'
const fs = require('node:fs'), path = require('node:path');
${copyProbe}
const bus = path.join(process.env.HOME, '.agent-bus');
const file = path.join(bus, 'config.json');
const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
const projectsFile = path.join(process.env.HOME, '.local/share/trantor-machine/projects.json');
const previous = fs.existsSync(projectsFile) ? JSON.parse(fs.readFileSync(projectsFile, 'utf8')) : [];
const selected = ${JSON.stringify(plans.map(row => row.project))};
const managed = Object.keys(config.projectFolders || {}).filter(project => config.projectFolders[project] === path.join(process.env.HOME, 'development', project));
const names = [...new Set([...previous, ...selected, ...managed])], gone = new Set();
for (const project of names) {
  const usual = path.join(process.env.HOME, 'development', project);
  const folder = config.projectFolders?.[project] || usual;
  // A folder chosen elsewhere can be on a disk that's not connected now.
  if (!lacksCopy(folder) || (folder !== usual && !fs.existsSync(folder))) continue;
  // Never recursively delete an interrupted checkout or anyone's work.
  try { if (!fs.lstatSync(usual).isSymbolicLink() && fs.readdirSync(usual).length === 0) fs.rmdirSync(usual); } catch {}
  gone.add(project);
  if (config.hubs) delete config.hubs[project];
  if (config.projectFolders) delete config.projectFolders[project];
}
const write = (target, value) => { fs.writeFileSync(target + '.setup', JSON.stringify(value, null, 2) + '\\n', {mode:0o600}); fs.renameSync(target + '.setup', target); };
if (fs.existsSync(file)) write(file, config);
if (fs.existsSync(projectsFile)) write(projectsFile, previous.filter(project => !gone.has(project)));
console.log('unchanged');
JS
`;
}
export function existingCopiesScript(plans) {
  return `${PREFIX}
node <<'JS'
const fs = require('node:fs'), path = require('node:path');
${copyProbe}
const file = path.join(process.env.HOME, '.agent-bus/config.json');
const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
const wanted = ${JSON.stringify(plans.map(row => row.project))};
console.log(JSON.stringify(wanted.filter(project => hasCopy(config.projectFolders?.[project] || path.join(process.env.HOME, 'development', project)))));
JS
`;
}
