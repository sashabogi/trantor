// Legacy lesson metadata is inferred once; the retained classification explains each decision.
export const LESSON_ROLES = new Set(["seat", "orchestrator", "both"]);
const AGENTS = new Set(["global", "codex", "claude", "kimi", "gemini", "deepseek", "glm", "opencode", "dsh", "openrouter"]);
const NON_PROJECTS = new Set(["bus-host", "development", "duty"]);
const ORCHESTRATOR = /send a fresh contract|contract(?:\/spec)?s?(?: files)? (?:must|should)|every contract|before (?:giving|sending)|(?:tell|telling|instruct|hand) (?:a |the )?seat|(?:spawn (?:a |the )?(?:seat|crew|gemini)|crew spawn|freshly spawned|reassign|delegat|supervise|teardown)|trantor (?:up|down|swap)|crew-runner processes|route .*work|pin a .*model|kickoff prompt|handoff summaries/i;
const SEAT = /your (?:card|work|files|turn)|assigned files?|seats? (?:commit|run|edit)|worktree|before (?:claiming|reporting)|never edit|test|build|compil/i;
const authorProject = l => String(l.by || "").includes(":") ? String(l.by).split(":").pop() : "";
const projectKey = value => String(value || "").toLowerCase();

export function lessonProjects(lessons, projects = []) {
  const configured = String(process.env.TRANTOR_LEGACY_PROJECTS || "").split(",").map(p => p.trim()).filter(Boolean);
  return [...new Set([...projects, ...configured, ...lessons.map(authorProject)]
    .map(projectKey).filter(p => p && !NON_PROJECTS.has(p)))];
}

function mentionedProjects(text, projects) {
  const words = text.toLowerCase();
  return projects.filter(p => p !== "trantor" && new RegExp(`(^|[^a-z0-9-])${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z0-9-])`).test(words));
}

export function classifyLesson(lesson, projects = []) {
  const text = String(lesson.text || "");
  const scope = projectKey(lesson.scope);
  const author = projectKey(authorProject(lesson));
  const named = mentionedProjects(text, projects);
  const scoped = scope && !AGENTS.has(scope) ? scope : "";
  const inferred = scoped || (NON_PROJECTS.has(author) ? "" : author);
  const project = lesson.project || inferred || (named.length === 1 ? named[0] : named.length ? "unknown" : "*");
  const seatProhibition = /Never run trantor up\/down\/prune\/swap/.test(text);
  const role = lesson.role || (seatProhibition ? "seat" : ORCHESTRATOR.test(text) ? "orchestrator" : SEAT.test(text) ? "seat" : "both");
  return { project, role, namedProjects: named, classification: `${lesson.project ? "explicit" : scoped ? "scope" : inferred ? "author" : named.length ? "text" : "global"}; ${lesson.role ? "explicit role" : role === "both" ? "shared guidance" : "text role"}` };
}

export function migrateLessons(lessons, projects = []) {
  const known = lessonProjects(lessons, projects);
  let changed = false;
  for (const lesson of lessons) {
    if (lesson.lessonVersion === 1) continue;
    const metadata = classifyLesson(lesson, known);
    let replacement = "";
    if (lesson.text.startsWith("Move cards todo->doing->testing->done.")) replacement = "Seats move their cards from todo to doing to testing, with a note naming the verified commit and their own test results. Stop at testing; the orchestrator runs the card drill and closes it. Report failed checks on the bus and mark the card failed.";
    if (lesson.text.includes("git rebase <branch>")) replacement = "To realign a seat after harvest, run `trantor sync` from its worktree. The runner aligns the assigned base and preserves unharvested commits. Never manually reset, rebase or check out the seat branch; verify the contract base is an ancestor of HEAD.";
    if (lesson.text.includes("git checkout -b <branch> <sha>")) replacement = "Every contract names the integration base SHA. The runner aligns the existing seat branch before the turn and preserves unharvested commits. Seats never create branches; verify the base is an ancestor of HEAD, and report a blocked card if it is not.";
    if (replacement) {
      lesson.revisions = [...(lesson.revisions || []), { text: lesson.text, by: lesson.by, ts: lesson.ts }].slice(-5);
      lesson.text = replacement;
    }
    Object.assign(lesson, metadata, { lessonVersion: 1 });
    changed = true;
  }
  return changed;
}

export function selectLessons(lessons, { agent = "", project = "", role = "both" } = {}) {
  const target = projectKey(project);
  return lessons.filter(l => (l.scope === "global" || l.scope === agent || projectKey(l.scope) === target)
    && (!target || l.project === "*" || projectKey(l.project) === target)
    && (!target || (l.namedProjects || []).every(p => p === target))
    && (role === "both" || (l.role || "both") === "both" || l.role === role));
}
