import { basename } from 'node:path';

const VIDEO = 'mp4|mov|m4v|avi|mkv|webm|mpg|mpeg|mxf|mts|m2ts';
const AUDIO = 'wav|mp3|m4a|aac|flac|aiff|aif|ogg|opus|caf|mid|midi';
const MODEL = 'usdz|usd|usda|usdc|glb|gltf|blend|fbx|obj|ply|spz|stl|3mf|3ds|dae';
const DOCUMENT = 'pdf|doc|docx|odt|rtf|txt|md|pages|ppt|pptx|key|xls|xlsx|ods|csv|numbers|epub';
export const personalOutput = new RegExp(`\\.(?:${VIDEO}|${AUDIO}|${MODEL}|${DOCUMENT})$`, 'i');
const personalName = new RegExp(`\\.(?:${VIDEO}|${AUDIO}|${MODEL}|${DOCUMENT}|png|jpg|jpeg|gif|webp|heic|heif|tif|tiff|svg|avif|bmp|exr)$`, 'i');
const COMMON = new Set(['node_modules', 'target', 'dist', 'deriveddata', '.build', '.next', '.turbo', 'build', 'lib', 'src',
  '.agent-bus-out', '.scratch', '.npm', '.pnpm-store', '.yarn-cache', 'cargo-target', 'package.json', 'package-lock.json',
  'pnpm-lock.yaml', 'yarn.lock', 'cargo.toml', 'cargo.lock', 'tsconfig.json', 'readme.md', 'license', 'changelog.md']);
const scratch = part => part === '.agent-bus-out' || part === '.scratch';
const qualifies = name => !COMMON.has(name.toLowerCase()) && (personalName.test(name) || name.length >= 8);
const cache = new WeakMap();

// Index each fresh hub snapshot once, instead of searching megabytes for every file.
export function referenceIndex(map, project) {
  const text = map?.get(project);
  if (text == null) return null;
  let projects = cache.get(map);
  if (!projects) { projects = new Map(); cache.set(map, projects); }
  if (projects.get(project)?.text === text) return projects.get(project);
  const index = { text, paths: new Set(), names: new Set(), containers: new Set() };
  for (const match of text.matchAll(/[^\s"'`<>()[\]{},;=:\\!?]+/gu)) {
    const token = match[0].replace(/\.+$/, '');
    const parts = token.split('/').filter(part => part && part !== '.');
    if (!parts.length) continue;
    const name = parts.at(-1);
    if (parts.length === 1 && qualifies(name)) index.names.add(name);
    // A two-part suffix identifies an entry. Its parents identify containing output,
    // but a bare build word and the scratch root alone never identify an artifact.
    for (let end = 2; end <= parts.length; end++) {
      for (let start = 0; start < end - 1; start++) index.paths.add(parts.slice(start, end).join('/'));
    }
    const at = parts.findLastIndex(scratch);
    if (at >= 0 && parts[at + 1]) index.containers.add(parts.slice(at, at + 2).join('/'));
  }
  projects.set(project, index);
  return index;
}
function boundedText(text, value) {
  let start = 0;
  for (;;) {
    const at = text.indexOf(value, start);
    if (at < 0) return false;
    const before = text[at - 1], after = text[at + value.length];
    if ((!before || !/[\p{L}\p{N}._-]/u.test(before)) && (!after || !/[\p{L}\p{N}._-]/u.test(after))) return true;
    start = at + value.length;
  }
}
export function referenced(index, path, { file = false } = {}) {
  const parts = path.split('/').filter(Boolean), name = basename(path);
  const at = parts.findLastIndex(scratch);
  if (at >= 0 && parts[at + 1] && index.containers.has(parts.slice(at, at + 2).join('/'))) return true;
  if (at >= 0 && parts.slice(at + 1, -1).some(name => name.length >= 8 && !COMMON.has(name.toLowerCase()) && index.names.has(name))) return true;
  // Personal extensions count as bare references only for files. Longer distinctive
  // names also identify containers; common build names are excluded from both cases.
  if (!COMMON.has(name.toLowerCase()) && ((file && personalName.test(name)) || name.length >= 8)) {
    if (index.names.has(name) || (/\s/.test(name) && boundedText(index.text, name))) return true;
  }
  const firstEnd = at >= 0 ? Math.min(parts.length, at + 3) : parts.length;
  for (let end = firstEnd; end <= parts.length; end++) {
    for (let start = 0; start < end - 1; start++) {
      const suffix = parts.slice(start, end).join('/');
      if (index.paths.has(suffix) || (/\s/.test(suffix) && boundedText(index.text, suffix))) return true;
    }
  }
  return false;
}
