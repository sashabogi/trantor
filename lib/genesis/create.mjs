import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signedGet, signedPost } from '../../hooks/lib/api.mjs';
import { newProjectEnrollment, saveEnrollmentNote } from '../new-enrollment.mjs';
import { enrollGenesis } from '../new-start.mjs';
import { readConfig, writeConfigPublic, writeProjectId, resolveHub, setProjectHub } from '../project.mjs';
import { setAutonomy } from '../autonomy.mjs';
import { trustCreatedClaudeProject } from '../claude-project-trust.mjs';
import { sensitivePath } from './inspect.mjs';
import { prepareFolder, firstVersion, savePlan, runGit } from './folder.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
async function checkHubName(name, retry) {
  if (retry) return;
  const session = `genesis:${name}`;
  await enrollGenesis(resolveHub(name), session, name);
  const response = await signedGet('/projects', { session, project: name, timeoutMs: 8000 });
  if (!response.ok || !Array.isArray(response.json?.projects)) throw new Error('Could not check whether this project name is already in use. Try again.');
  if (response.json.projects.some(row => String(row.project).toLowerCase() === name.toLowerCase())) throw new Error(`The project name ${name} is already taken. Choose another name.`);
}
export async function publishProject(plan, brief) {
  const { name, state } = plan;
  const session = `genesis:${name}`, hub = resolveHub(name);
  setProjectHub(name, hub);
  await enrollGenesis(hub, session, name);
  // The tool authenticates project writes without registering a live seat.
  const post = async (path, body) => {
    const r = await signedPost(path, body, { session, project: name, timeoutMs: 8000 });
    if (!r.ok) throw new Error(`Could not save the project: ${r.json?.error || `hub answered ${r.status}`}. Try again.`);
    return r.json;
  };
  try {
    if (!state.published) {
      await post('/project', { project: name, brief: (brief || `Project ${name}`).slice(0, 600), by: session });
      state.published = true; savePlan(plan);
    }
    if (!state.card) {
      const reply = await post('/task', { project: name, title: `genesis: ${name}`, status: 'todo', by: session, note: 'Project created with trantor new.' });
      state.card = reply?.task?.id ?? null; savePlan(plan);
    }
    return { hub, card: state.card };
  } finally {
    // Creating a card touches presence even without /register. End only our own tool session.
    await post('/unregister', { session, project: name });
  }
}
export async function createProject({ name, folder, source, leaveOut = [], brief = '', permissions, conventions = '', progress = () => {}, publish = publishProject }) {
  if (!['ask', 'bypass'].includes(permissions)) throw new Error('Choose whether agents ask before acting.');
  // A supplied review must never silently replace the person's existing brief.
  const briefPath = join(folder, 'docs', 'PRD.md');
  if (brief && existsSync(briefPath) && readFileSync(briefPath, 'utf8').trimEnd() !== brief.trimEnd()) throw new Error('docs/PRD.md already has a different brief. Keep it or choose another folder.');
  let step = 'git';
  const emit = (state, detail) => progress({ project: name, step, state, ...(detail && { detail }) });
  try {
    emit('running');
    const plan = await prepareFolder({ name, folder, source, leaveOut, beforeCreate: retry => checkHubName(name, retry) });
    emit(plan.info.git === 'none' ? 'done' : 'skipped');
    step = 'version'; emit('running');
    writeProjectId(plan.dir, name, 'trantor new');
    if (brief) { mkdirSync(join(plan.dir, 'docs'), { recursive: true }); writeFileSync(join(plan.dir, 'docs', 'PRD.md'), brief.trimEnd() + '\n'); }
    const claude = join(plan.dir, 'CLAUDE.md');
    if (existsSync(claude)) {
      if (conventions && !readFileSync(claude, 'utf8').includes('## Trantor conventions')) appendFileSync(claude, '\n' + conventions + '\n');
    } else {
      const found = plan.info.files.length ? plan.info.files.map(f => f.path)
        : readdirSync(plan.dir).filter(path => !['.git', '.trantor', 'CLAUDE.md'].includes(path) && !sensitivePath(path)).slice(0, 8);
      const files = found.map(path => '`' + path + '`').join(', ');
      const context = brief ? 'Read the project brief in `docs/PRD.md`.' : files ? `This folder contains the project files. Start with ${files}.` : plan.info.empty ? "Begin with the operator's first instruction." : 'This folder contains existing project files. Read them before making changes.';
      writeFileSync(claude, `# ${name}\n\n${context}\n${conventions}`);
    }
    const seatEnrollment = newProjectEnrollment(name);
    saveEnrollmentNote(plan.dir, seatEnrollment);
    if (seatEnrollment?.note) emit('running', seatEnrollment.note);
    const committed = await firstVersion(plan); emit(committed ? 'done' : 'skipped');
    step = 'project'; emit('running');
    const hook = spawnSync(process.execPath, [join(root, 'bin', 'init-hooks.mjs')], { cwd: plan.dir, encoding: 'utf8', timeout: 15000 });
    if (hook.status !== 0) throw new Error(`Could not install the project hook: ${hook.stderr || hook.error?.message}. Try again.`);
    const config = readConfig();
    config.projectFolders = { ...config.projectFolders, [name]: plan.dir }; writeConfigPublic(config);
    setAutonomy(name, { harness: permissions === 'bypass' ? 'bypass' : 'prompt' });
    if (!plan.info.exists) trustCreatedClaudeProject(plan.dir);
    const published = await publish(plan, brief);
    plan.state.complete = true; savePlan(plan); emit('done');
    return { name, project: name, parent: dirname(plan.dir), dir: plan.dir, branch: runGit(plan.dir, ['branch', '--show-current'], process.env) || 'main', permissions, seatEnrollment, ...published };
  } catch (error) {
    emit('failed', error.message); throw error;
  }
}
