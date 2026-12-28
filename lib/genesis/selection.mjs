import { basename, extname, posix } from 'node:path';
import { literalPattern, sensitivePath, underDirectory } from './paths.mjs';

const DEPENDENCY = /^(?:node_modules|\.?venv|site-packages|vendor|__pycache__|target|DerivedData|\.build|\.cache|dist|build)$/i;
const SOURCE = /\.(?:[cm]?[jt]sx?|py|pyi|rs|go|c|cc|cpp|cxx|h|hpp|m|mm|swift|java|kt|rb|php|sh|bash|zsh|ps1|html|css|scss|vue|svelte|blood)$/i;
const MEDIA = /\.(?:blend\d*|glb|gltf|usdz?|obj|fbx|stl|ply|bin|anim|npz|npy|hdr|exr|png|jpe?g|webp|tiff?|bmp|gif|mp4|mov|mkv|webm|avi|wav|mp3|flac|ogg|zip|tgz|gz|7z|tar)$/i;
const MANIFEST = /^(?:package\.json|Cargo\.toml|Package\.swift|project\.ya?ml|go\.mod|pyproject\.toml|pom\.xml|build\.gradle)$/i;

function directoryFiles(all) {
  const folders = new Map();
  for (const file of all) {
    for (let dir = posix.dirname(file.path); dir !== '.'; dir = posix.dirname(dir)) {
      if (!folders.has(dir)) folders.set(dir, []);
      folders.get(dir).push(file);
    }
  }
  return folders;
}
export function selectExclusions(scan) {
  const folders = directoryFiles(scan.all);
  const directories = new Set(scan.nested);
  for (const dir of folders.keys()) if (DEPENDENCY.test(basename(dir))) directories.add(dir);
  for (const file of scan.all) if (basename(file.path) === 'pyvenv.cfg' && posix.dirname(file.path) !== '.') directories.add(posix.dirname(file.path));
  const explicitFiles = new Set(), rules = [];
  for (const dir of [...directories].sort((a, b) => a.length - b.length)) {
    if (!underDirectory(posix.dirname(dir), directories)) rules.push({ path: dir, pattern: literalPattern(dir) + '/' });
  }
  const excluded = path => underDirectory(path, directories) || explicitFiles.has(path);
  // Classify by bytes after dependencies are removed, so packaged Python does not count as own source.
  for (const [dir, all] of [...folders].sort(([a], [b]) => a.split('/').length - b.split('/').length || a.localeCompare(b))) {
    if (underDirectory(dir, directories)) continue;
    const own = all.filter(file => !excluded(file.path) && !sensitivePath(file.path));
    if (own.some(file => posix.dirname(file.path) === dir && MANIFEST.test(basename(file.path)))) continue;
    const media = own.filter(file => MEDIA.test(file.path));
    const mediaBytes = media.reduce((sum, file) => sum + file.bytes, 0);
    const bytes = own.reduce((sum, file) => sum + file.bytes, 0);
    if (mediaBytes < 64_000_000 || mediaBytes < bytes * 0.85) continue;
    if (!own.some(file => SOURCE.test(file.path))) {
      directories.add(dir);
      rules.push({ path: dir, pattern: literalPattern(dir) + '/' });
    } else {
      const extensions = new Set(media.map(file => extname(file.path)));
      for (const extension of extensions) rules.push({ path: dir, pattern: literalPattern(dir) + '/**/*' + extension });
      for (const file of media) explicitFiles.add(file.path);
    }
  }
  for (const file of scan.all) {
    if (!excluded(file.path) && !sensitivePath(file.path) && file.bytes >= 25 * 1024 ** 2) {
      explicitFiles.add(file.path); rules.push({ path: file.path, pattern: literalPattern(file.path) });
    }
  }
  const groups = new Map();
  for (const rule of rules) {
    if (underDirectory(posix.dirname(rule.path), directories)) continue;
    const path = rule.path.split('/')[0];
    if (!groups.has(path)) groups.set(path, { path, bytes: 0, patterns: [], partial: false });
    groups.get(path).patterns.push(rule.pattern);
  }
  for (const file of scan.all) {
    const row = groups.get(file.path.split('/')[0]);
    if (!row) continue;
    if (excluded(file.path)) row.bytes += file.bytes;
    else if (!sensitivePath(file.path)) row.partial = true;
  }
  return { big: [...groups.values()].sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path)), excluded };
}
const TOPICS = ['handoff', 'kickoff', 'brief', 'prd', 'spec', 'plan', 'readme'];
function documentRank(path) {
  const words = basename(path, extname(path)).toLowerCase().split(/[^a-z0-9]+/);
  const rank = TOPICS.findIndex(topic => words.includes(topic));
  return rank < 0 ? TOPICS.length : rank;
}
export function firstMessageFiles(all, excluded) {
  return all.filter(file => /\.md$/i.test(file.path) && file.bytes <= 2 * 1024 ** 2
    && !/^(?:claude|agents|gemini)(?:[._-]|$)/i.test(basename(file.path))
    && !sensitivePath(file.path) && !excluded(file.path))
    .sort((a, b) => documentRank(a.path) - documentRank(b.path) || a.path.split('/').length - b.path.split('/').length || a.path.localeCompare(b.path))
    .slice(0, 4);
}
