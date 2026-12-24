import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const HOUR_MS = 60 * 60_000;
const COMMIT_CAP = 200;
const REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const DEFAULT_INTEGRATION_REFS = ["origin/swarm/merge", "swarm/merge"];
const DOCS = /^(?:docs?\/)|(?:^|\/)(?:README|CHANGELOG|LICENSE)(?:\.[^/]*)?$|\.(?:md|mdx|rst|adoc)$/i;

async function git(cwd, args) {
  try {
    const { stdout } = await execFileAsync("git", ["--no-optional-locks", ...args], {
      cwd, encoding: "utf8", timeout: 15_000, maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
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
    const [sha, seconds, ...tail] = header.split("\x1f");
    if (!/^[a-f0-9]{40}$/.test(sha)) continue;
    const trailerText = tail.pop() || "";
    const subject = tail.join("\x1f");
    const paths = (end < 0 ? "" : record.slice(end + 1)).split(/\r?\n/).map(path => path.trim()).filter(Boolean);
    commits.push({
      sha, subject: subject.slice(0, 500), committedAt: Number(seconds) * 1000,
      trailers: trailerText.split(";").map(value => value.trim()).filter(Boolean),
      paths, cards: [...new Set([...subject.matchAll(/#(\d{1,7})(?!\d)/g)].map(match => Number(match[1])))],
    });
  }
  return commits;
}

function hasOwnTrailer(trailers, seat, project) {
  return trailers.some(value => value === seat || (project ? value === `${seat}:${project}` : value.startsWith(`${seat}:`)));
}

// Untrailered commits count only when the branch reflog records a direct `git commit` in this
// worktree's history, never a merge, fast-forward or rebase that brought someone else's commit in.
async function worktreeCommitShas(cwd, branch, runGit) {
  const localBranch = branch.startsWith("origin/") ? branch.slice(7) : branch;
  const raw = await runGit(cwd, ["log", "-g", "--max-count=2000", "--format=%H%x1f%gs", localBranch]).catch(() => "");
  const shas = new Set();
  for (const line of raw.split("\n")) {
    const [sha, action = ""] = line.split("\x1f");
    if (/^[a-f0-9]{40}$/.test(sha || "") && /^commit(?::| \()/.test(action)) shas.add(sha);
  }
  return shas;
}

async function existingShas(cwd, refs, runGit) {
  const shas = [];
  for (const ref of refs) {
    if (!validRef(ref)) continue;
    const sha = await runGit(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).catch(() => "");
    if (/^[a-f0-9]{40}$/m.test(String(sha))) shas.push(String(sha).trim());
  }
  return [...new Set(shas)];
}

export async function fetchMain({ cwd, main = "origin/main", runGit = git }) {
  if (!validRef(main) || !main.startsWith("origin/") || main.length === 7) throw new Error("invalid origin main ref");
  const branch = main.slice(7);
  await runGit(cwd, ["fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
}

export async function unmergedCommits({
  cwd, branch, main = "origin/main", runGit = git, seat = "", project = "", integrationRefs = DEFAULT_INTEGRATION_REFS,
}) {
  if (!validRef(branch) || !validRef(main)) throw new Error("invalid branch or main ref");
  const branchSha = await runGit(cwd, ["rev-parse", "--verify", "--quiet", `${branch}^{commit}`]).catch(() => "");
  if (!/^[a-f0-9]{40}$/m.test(String(branchSha))) return { branch, main, commits: [] };
  const ownerSeat = seat || branch.replace(/^origin\//, "").replace(/^seat\//, "");
  const integrated = await existingShas(cwd, integrationRefs, runGit);
  const [log, cherry, ownShas] = await Promise.all([
    runGit(cwd, [
      "log", "--reverse", `--max-count=${COMMIT_CAP}`,
      "--format=%x1e%H%x1f%ct%x1f%s%x1f%(trailers:key=Trantor-Seat,valueonly,separator=;)",
      "--name-only", `${main}..${branch}`, ...integrated.map(sha => `^${sha}`),
    ]),
    runGit(cwd, ["cherry", main, branch]),
    worktreeCommitShas(cwd, branch, runGit),
  ]);
  const equivalent = new Set(cherry.split("\n").filter(line => line.startsWith("- ")).map(line => line.slice(2).trim()));
  const commits = parseLog(log)
    .filter(commit => !equivalent.has(commit.sha))
    .filter(commit => commit.trailers.length ? hasOwnTrailer(commit.trailers, ownerSeat, project) : ownShas.has(commit.sha))
    .map(commit => {
      const wip = /^(?:wip\b|work in progress\b)/i.test(commit.subject);
      const docsOnly = commit.paths.length > 0 && commit.paths.every(path => DOCS.test(path));
      return { sha: commit.sha, subject: commit.subject, committedAt: commit.committedAt, cards: commit.cards, wip, docsOnly, finished: !wip };
    });
  return { branch, main, commits };
}

export async function scanSeatBranches({
  cwd, project, main = "origin/main", post = null, now = () => Date.now(), runGit = git,
  fetch = () => fetchMain({ cwd, main, runGit }), integrationRefs = DEFAULT_INTEGRATION_REFS, knownSeats = [],
}) {
  await fetch();
  const raw = await runGit(cwd, ["for-each-ref", "--format=%(refname:short)", "refs/heads/seat/", "refs/remotes/origin/seat/"]);
  const groups = new Map();
  for (const ref of raw.split("\n").map(line => line.trim()).filter(Boolean)) {
    const seat = ref.replace(/^origin\//, "").replace(/^seat\//, "");
    if (!seat || seat.includes("/")) continue;
    if (!groups.has(seat)) groups.set(seat, []);
    groups.get(seat).push(ref);
  }
  for (const seat of knownSeats) if (!groups.has(seat)) groups.set(seat, []);
  const reports = [];
  for (const seat of [...groups.keys()].sort()) {
    const refs = (groups.get(seat) || []).sort((a, b) => Number(b.startsWith("seat/")) - Number(a.startsWith("seat/")) || a.localeCompare(b));
    const commits = new Map();
    for (const ref of refs) {
      // A branch from before main's history began shares nothing with it and can't be merged any more.
      if (!await runGit(cwd, ["merge-base", main, ref]).catch(() => "")) continue;
      const result = await unmergedCommits({ cwd, branch: ref, main, runGit, seat, project, integrationRefs });
      for (const commit of result.commits) if (!commits.has(commit.sha)) commits.set(commit.sha, commit);
    }
    const report = {
      session: `${seat}:${project}`, seat, project, branch: refs[0] || `seat/${seat}`, main,
      observedAt: now(), commits: [...commits.values()].slice(-COMMIT_CAP),
    };
    // One seat the hub has forgotten must not hide the others.
    if (post) await post(report).catch(error => { report.refused = String(error?.message || error); });
    reports.push(report);
  }
  return reports;
}

export function createUnmergedReporter({
  cwd, branch, main = "origin/main", session, seat, project, post,
  collect = () => unmergedCommits({ cwd, branch, main, seat, project }), fetchMain: fetch = () => fetchMain({ cwd, main }), now = () => Date.now(),
  idleMs = HOUR_MS, log = () => {},
}) {
  let fingerprint = "", running = null, queued = false, interval = null, stopped = false;
  async function scan() {
    if (stopped) return;
    if (running) { queued = true; return running; }
    running = (async () => {
      do {
        queued = false;
        try { await fetch(); }
        catch (error) { log(`unmerged fetch failed: ${error?.message || error}`); return; }
        if (stopped) return;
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

function verifiedShas(task) {
  return (task.log || []).flatMap(entry =>
    [...String(entry.text || "").matchAll(/\bverified at\s+([0-9a-f]{7,40})\b/gi)].map(match => match[1]));
}

export function decorateUnmerged(tasks, peers) {
  const evidence = tasks.map(task => verifiedShas(task).map(sha => sha.toLowerCase()));
  const prefixLengths = new Set(evidence.flatMap(shas => shas.map(sha => sha.length)));
  const byCard = new Map(), byPrefix = new Map();
  const add = (index, key, entry) => {
    const list = index.get(key);
    if (list) list.push(entry); else index.set(key, [entry]);
  };
  for (const [session, peer] of Object.entries(peers || {})) {
    if (!Array.isArray(peer?.unmerged?.commits)) continue;
    const project = peer.unmerged.project || peer.project || "";
    for (const commit of peer.unmerged.commits) {
      const entry = {
        sha: commit.sha, subject: commit.subject, committedAt: commit.committedAt,
        seat: peer.unmerged.seat || session.split(":")[0], session, branch: peer.unmerged.branch,
        wip: !!commit.wip, docsOnly: !!commit.docsOnly, finished: commit.finished !== false,
      };
      for (const id of commit.cards || []) add(byCard, `${project}\0${id}`, entry);
      for (const length of prefixLengths) add(byPrefix, `${project}\0${commit.sha.slice(0, length).toLowerCase()}`, entry);
    }
  }
  return tasks.map((task, index) => {
    const found = new Map();
    for (const entry of byCard.get(`${task.project}\0${task.id}`) || []) found.set(`${entry.session}\0${entry.sha}`, entry);
    for (const sha of evidence[index]) {
      for (const entry of byPrefix.get(`${task.project}\0${sha}`) || []) found.set(`${entry.session}\0${entry.sha}`, entry);
    }
    const unmerged = [...found.values()];
    if (!unmerged.length) return task;
    const seats = [...new Set(unmerged.map(commit => commit.seat))];
    const decorated = Object.create(Object.getPrototypeOf(task), Object.getOwnPropertyDescriptors(task));
    decorated.unmerged = unmerged;
    decorated.notOnMain = `not on main yet, on ${seats.join(", ")}`;
    return decorated;
  });
}
