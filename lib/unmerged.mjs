import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const HOUR_MS = 60 * 60_000;
const COMMIT_CAP = 200;
const REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const DOCS = /^(?:docs?\/)|(?:^|\/)(?:README|CHANGELOG|LICENSE)(?:\.[^/]*)?$|\.(?:md|mdx|rst|adoc)$/i;

async function git(cwd, args) {
  try {
    const { stdout } = await execFileAsync("git", ["--no-optional-locks", ...args], {
      cwd, encoding: "utf8", timeout: 15_000, maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    throw new Error(String(error?.stderr || error?.message || "git failed").trim());
  }
}

function validRef(value) {
  return REF.test(value) && !value.includes("..") && !value.includes("@{") && !value.includes("//");
}

function parseLog(raw) {
  const commits = [];
  for (let record of raw.split("\x1e")) {
    record = record.replace(/^\r?\n/, "");
    if (!record.trim()) continue;
    const end = record.indexOf("\n");
    const header = end < 0 ? record : record.slice(0, end);
    const [sha, seconds, ...subject] = header.split("\x1f");
    if (!/^[a-f0-9]{40}$/.test(sha)) continue;
    const paths = (end < 0 ? "" : record.slice(end + 1)).split(/\r?\n/).map(path => path.trim()).filter(Boolean);
    commits.push({
      sha, subject: subject.join("\x1f").slice(0, 500), committedAt: Number(seconds) * 1000,
      paths, cards: [...new Set([...subject.join("\x1f").matchAll(/#(\d{1,7})(?!\d)/g)].map(match => Number(match[1])))],
    });
  }
  return commits;
}

export async function unmergedCommits({ cwd, branch, main = "origin/main", runGit = git }) {
  if (!validRef(branch) || !validRef(main)) throw new Error("invalid branch or main ref");
  const [log, cherry] = await Promise.all([
    runGit(cwd, ["log", "--reverse", `--max-count=${COMMIT_CAP}`, "--format=%x1e%H%x1f%ct%x1f%s%x1f", "--name-only", `${main}..${branch}`]),
    runGit(cwd, ["cherry", main, branch]),
  ]);
  const equivalent = new Set(cherry.split("\n").filter(line => line.startsWith("- ")).map(line => line.slice(2).trim()));
  const commits = parseLog(log).filter(commit => !equivalent.has(commit.sha)).map(({ paths, ...commit }) => ({
    ...commit,
    wip: /^(?:wip\b|work in progress\b)/i.test(commit.subject),
    docsOnly: paths.length > 0 && paths.every(path => DOCS.test(path)),
  })).map(commit => ({ ...commit, finished: !commit.wip }));
  return { branch, main, commits };
}

export function createUnmergedReporter({
  cwd, branch, main = "origin/main", session, seat, project, post,
  collect = () => unmergedCommits({ cwd, branch, main }), now = () => Date.now(),
  idleMs = HOUR_MS, log = () => {},
}) {
  let fingerprint = "", running = null, queued = false, interval = null, stopped = false;
  async function scan() {
    if (stopped) return;
    if (running) { queued = true; return running; }
    running = (async () => {
      do {
        queued = false;
        const snapshot = await collect();
        const next = JSON.stringify({ branch: snapshot.branch, main: snapshot.main, commits: snapshot.commits });
        if (next === fingerprint) continue;
        if (stopped) return;
        await post({ ...snapshot, session, seat, project, observedAt: now() });
        fingerprint = next;
      } while (queued && !stopped);
    })().finally(() => { running = null; });
    return running;
  }
  const background = () => { scan().catch(error => log(`unmerged report failed: ${error?.message || error}`)); };
  return {
    start() {
      if (interval || stopped) return;
      background();
      interval = setInterval(background, idleMs);
      interval.unref?.();
    },
    turnEnded: scan,
    scan,
    stop() { stopped = true; if (interval) clearInterval(interval); interval = null; },
  };
}

function sameSha(a, b) {
  const left = String(a || "").toLowerCase(), right = String(b || "").toLowerCase();
  return left.length >= 7 && right.length >= 7 && (left.startsWith(right) || right.startsWith(left));
}

function verifiedShas(task) {
  return (task.log || []).flatMap(entry =>
    [...String(entry.text || "").matchAll(/\bverified at\s+([0-9a-f]{7,40})\b/gi)].map(match => match[1]));
}

export function decorateUnmerged(tasks, peers) {
  const rows = Object.entries(peers || {}).filter(([, peer]) => Array.isArray(peer?.unmerged?.commits));
  return tasks.map(task => {
    const unmerged = [];
    for (const [session, peer] of rows) {
      if (peer.project && task.project && peer.project !== task.project) continue;
      for (const commit of peer.unmerged.commits) {
        if (!commit.cards?.includes(task.id) && !verifiedShas(task).some(sha => sameSha(sha, commit.sha))) continue;
        unmerged.push({
          sha: commit.sha, subject: commit.subject, committedAt: commit.committedAt,
          seat: peer.unmerged.seat || session.split(":")[0], session, branch: peer.unmerged.branch,
          wip: !!commit.wip, docsOnly: !!commit.docsOnly, finished: commit.finished !== false,
        });
      }
    }
    if (!unmerged.length) return task;
    const seats = [...new Set(unmerged.map(commit => commit.seat))];
    return { ...task, unmerged, notOnMain: `not on main yet, on ${seats.join(", ")}` };
  });
}
