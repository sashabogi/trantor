// Recent work: the last commits, each with the files it touched, from git. Plain facts; the
// map turns them into short plain-words entries.
import { gitRun } from './floorplan/common.mjs';
import { maskSecrets } from './floorplan/mask.mjs';

const RS = '\x1e', US = '\x1f';

// Recent commits, newest first; copies without git history have no recent work.
export function recentCommits(root, { limit = 5, days = 14 } = {}) {
  let out;
  try {
    ({ out } = gitRun(root, ['log', `--since=${days} days ago`, `--format=${RS}%H${US}%cI${US}%s`, '--name-only', '-z', '--diff-merges=first-parent', `-${limit}`]));
  } catch {
    return [];
  }
  if (!out) return [];
  const commits = [];
  let cur = null;
  for (const line of out.split('\0')) {
    if (line.startsWith(RS)) {
      if (cur) commits.push(cur);
      if (commits.length >= limit) break;
      const [sha, at, ...rest] = line.slice(1).split(US);
      cur = { sha: sha?.slice(0, 7), at, title: rest.join(US).trim(), files: [] };
    } else if (cur && line.trim()) {
      cur.files.push(line.replace(/^\n/, ''));
    }
  }
  if (cur && commits.length < limit) commits.push(cur);
  return commits.filter((c) => c.sha);
}

/** Describe only what changed, without claiming what an unseen diff does. */
export function describeRecent(commit, groups, names) {
  const touched = groups.filter(g => g.files.some(f => commit.files.includes(f.path)));
  const partNames = touched.map(g => names.parts[g.id]?.name).filter(Boolean);
  const raw = maskSecrets(commit.title).replace(/^(?:feat|fix|docs|test|chore|refactor|perf|build|ci|style)(?:\([^)]*\))?!?:\s*/i, '').trim();
  const technical = !raw || /(?:[\w.-]+\/(?:[\w./-]+)|\b[\w-]+\.(?:mjs|cjs|js|ts|tsx|json|swift|py)\b|\b(?:refactor|middleware|schema|API|MCP|ORM|regex|SHA|WIP)\b|[{}_=]|\b[a-f0-9]{7,40}\b)/i.test(raw) || /[a-z][A-Z][a-z]/.test(raw);
  const descriptions = [...new Set(commit.files.map(f => names.files[f]?.short || names.files[f]?.summary).filter(Boolean))].slice(0, 3);
  const title = technical ? (partNames.length ? `Changes to ${partNames.slice(0, 3).join(', ')}` : 'Project history updated') : raw;
  const detail = technical && descriptions.length ? `Changed files described as: ${descriptions.join(' ')}` : title;
  const scope = partNames.length ? `Parts touched: ${partNames.join(', ')}.` : commit.files.length ? 'These files are outside the mapped parts.' : 'No files changed.';
  return { title: title.slice(0, 300), text: maskSecrets(technical ? `${detail}${/[.!?]$/.test(detail) ? '' : '.'} ${scope}` : scope).slice(0, 2000), at: commit.at.slice(0, 10), commits: [commit.sha], files: commit.files.slice(0, 10) };
}
