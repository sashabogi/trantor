import { dep } from "../dep.mjs";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const { z } = await dep("zod");

export const REGISTRY_PATH = join(dirname(fileURLToPath(import.meta.url)), "registry-data.json");

const cellsOf = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
const ticked = (cell) => /^`([^`]+)`$/.exec(cell)?.[1];

/** A Files cell: comma-separated backticked repo paths; a path ending in "/" is a directory prefix.
 *  Returns null when any entry is not backticked, so prose never turns into a glob. */
function filesOf(cell) {
  if (!cell || cell === "-") return [];
  const out = [];
  for (const part of cell.split(",").map((s) => s.trim()).filter(Boolean)) {
    const path = ticked(part);
    if (!path) return null;
    out.push(path);
  }
  return out;
}

/** The rows of the "## Registry" table: { id, feature, reads, origin, files, probeId, host, required,
 *  mapped }. Old four-column rows stay unmapped (files [], required false) and still name their own
 *  probe by id. Header and divider rows are dropped; a row without a backticked id is ignored. */
export function parseRegistry(markdown) {
  const lines = String(markdown || "").split("\n");
  const start = lines.findIndex((l) => /^##\s+Registry\b/.test(l));
  if (start < 0) return [];
  const rows = [];
  for (const line of lines.slice(start + 1)) {
    if (/^##\s/.test(line)) break;
    if (!line.trim().startsWith("|")) continue;
    const cells = cellsOf(line);
    const [idCell = "", feature = "", reads = "", origin = "", filesCell = "", probeCell = "", hostCell = "", requiredCell = ""] = cells;
    const id = /^`([a-z0-9-]+)`$/.exec(idCell)?.[1];
    if (!id) continue;
    const mapped = cells.length > 4;
    const files = mapped ? filesOf(filesCell) : [];
    const req = requiredCell.toLowerCase();
    rows.push({
      id, feature, reads, origin,
      files,
      probeId: mapped ? (ticked(probeCell) ?? (probeCell || null)) : id,
      host: mapped ? (hostCell || "any") : "any",
      required: mapped ? req === "yes" : false,
      requiredRaw: mapped ? req : "",
      mapped,
    });
  }
  return rows;
}

export function loadRegistry(path = REGISTRY_PATH) {
  const body = readFileSync(path, "utf8");
  // Keep Markdown overrides compatible with existing TRANTOR_FEATURES_PATH configurations.
  if (!path.endsWith(".json")) return parseRegistry(body);
  const rows = z.array(z.object({
    id: z.string().regex(/^[a-z0-9-]+$/), feature: z.string().min(1), reads: z.string().min(1),
    files: z.array(z.string()), probeId: z.string(), host: z.string(), required: z.boolean(),
  }).strict()).parse(JSON.parse(body));
  return rows.map(row => ({ ...row, origin: "", mapped: true, requiredRaw: row.required ? "yes" : "no" }));
}

const BAD_PATH = /(^\/)|(^|\/)\.\.(\/|$)|[*?[\]{}\s\\]/;

/** Malformed mappings are errors, not warnings: a mapped row needs exact repo paths (or "dir/"
 *  prefixes), a probe that exists in PROBES, a host, and Required-for-acceptance of yes or no. */
export function validateRegistry(rows, probes) {
  const errors = [];
  const seen = new Set();
  for (const row of rows) {
    if (seen.has(row.id)) errors.push(`${row.id}: listed twice`);
    seen.add(row.id);
    if (!row.mapped) continue;
    if (row.files === null) { errors.push(`${row.id}: Files must be backticked repo paths separated by commas`); continue; }
    if (!row.files.length) errors.push(`${row.id}: a mapped row needs at least one path in Files`);
    for (const f of row.files) if (BAD_PATH.test(f) || f === "/" || f === "") errors.push(`${row.id}: "${f}" is not an exact repo path or dir/ prefix`);
    if (!row.probeId) errors.push(`${row.id}: Probe is empty`);
    else if (!probes?.[row.probeId]) errors.push(`${row.id}: probe ${row.probeId} is not in lib/canary/probes.mjs`);
    if (!/^[a-z0-9-]+$/.test(row.host)) errors.push(`${row.id}: Host "${row.host}" is not a host kind (any, mac, …)`);
    if (row.requiredRaw !== "yes" && row.requiredRaw !== "no") errors.push(`${row.id}: Required-for-acceptance must be yes or no, not "${row.requiredRaw}"`);
  }
  return { ok: errors.length === 0, errors };
}

/** The hash a card's drill spec pins. Only the mapping columns count, so rewording a feature's prose
 *  does not force every open card to replan, while any change to paths, probe, host or required does. */
export function registryHash(rows) {
  const canon = rows
    .filter((r) => r.mapped)
    .map((r) => [r.id, [...(r.files || [])].sort(), r.probeId, r.host, r.required])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(canon)).digest("hex");
}

const WHOLE_REPO = new Set(["", ".", "./", "/", "*", "**", "**/*"]);

/** Repo-relative, forward slashes, no leading "./"; a trailing "/" survives because it marks a tree. */
export function normalizePath(p) {
  let s = String(p ?? "").trim().replace(/\\/g, "/");
  if (WHOLE_REPO.has(s)) return "";
  while (s.startsWith("./")) s = s.slice(2);
  return s.replace(/\/{2,}/g, "/");
}

const isTree = (p) => p === "" || p.endsWith("/");

/** Whether a claimed path or tree overlaps a registry path or prefix. */
export function pathsOverlap(claim, regPath) {
  const a = normalizePath(claim), b = normalizePath(regPath);
  if (a === "" || a === b) return true;
  if (isTree(a) && b.startsWith(a)) return true;
  if (isTree(b) && a.startsWith(b)) return true;
  return false;
}

/** Card creation / preflight: which features and probes a card must carry.
 *  claims: the card's claimed files or trees; declaredFeatures: card.features; noFeatureImpact: an
 *  owner-approved { approvedBy, reason } covering claimed paths no feature maps. A whole-repository
 *  claim attaches every mapped feature. ok is false while an unmapped path has no rationale. */
export function attachProbes({ rows, claims = [], declaredFeatures = [], noFeatureImpact = null }) {
  const mapped = rows.filter((r) => r.mapped && Array.isArray(r.files));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const features = new Set();
  const unmapped = [];
  const unknownFeatures = [];
  for (const raw of claims) {
    const claim = normalizePath(raw);
    const hits = mapped.filter((r) => r.files.some((f) => pathsOverlap(claim, f)));
    for (const r of hits) features.add(r.id);
    if (!hits.length) unmapped.push(claim);
  }
  for (const f of declaredFeatures) {
    if (byId.has(f)) features.add(f);
    else unknownFeatures.push(f);
  }
  const ids = [...features].sort();
  const required = ids.map((id) => byId.get(id)).filter((r) => r.required);
  const probeIds = [...new Set(required.map((r) => r.probeId))].sort();
  const hosts = Object.fromEntries(required.map((r) => [r.probeId, r.host]));
  const rationale = noFeatureImpact && String(noFeatureImpact.approvedBy || "").trim() && String(noFeatureImpact.reason || "").trim()
    ? { approvedBy: String(noFeatureImpact.approvedBy).trim(), reason: String(noFeatureImpact.reason).trim() } : null;
  const problems = [];
  if (unmapped.length && !rationale) problems.push(`no feature maps ${unmapped.join(", ")}: an owner-approved no-feature-impact rationale is required`);
  if (unknownFeatures.length) problems.push(`card.features names unknown feature${unknownFeatures.length === 1 ? "" : "s"} ${unknownFeatures.join(", ")}`);
  return {
    ok: problems.length === 0,
    problems,
    features: ids,
    probeIds,
    hosts,
    unmapped,
    noFeatureImpact: unmapped.length ? rationale : null,
    registryHash: registryHash(rows),
  };
}

/** Before acceptance: spec is what attachProbes persisted. Blocks on a changed registry, an unclaimed
 *  diff path or a failed probe; a required probe without a pass for this SHA and hash stays pending. */
export function acceptanceGate({ spec, rows, claims = [], diffPaths = [], artifactSha, reports = [] }) {
  const blocked = [], pending = [];
  const currentHash = registryHash(rows);
  if (!spec?.registryHash) blocked.push("the card carries no registry hash: attach probes at card creation");
  else if (spec.registryHash !== currentHash) blocked.push(`Canary registry changed since the card was planned (${spec.registryHash.slice(0, 12)} → ${currentHash.slice(0, 12)}): replan and reverify`);
  const covers = (raw, p) => { const c = normalizePath(raw); return c === "" || c === p || (isTree(c) && p.startsWith(c)); };
  const outside = diffPaths.map(normalizePath).filter((p) => !claims.some((c) => covers(c, p)));
  if (outside.length) blocked.push(`diff touches unclaimed path${outside.length === 1 ? "" : "s"} ${outside.join(", ")}`);
  if (!artifactSha) blocked.push("no artifact SHA to accept");
  const passed = [];
  for (const probeId of spec?.probeIds || []) {
    const mine = reports.filter((r) => r.probeId === probeId && r.artifactSha === artifactSha && r.registryHash === spec.registryHash);
    if (mine.some((r) => r.result === "fail")) blocked.push(`required probe ${probeId} failed on ${String(artifactSha).slice(0, 12)}`);
    else if (mine.some((r) => r.result === "pass")) passed.push(probeId);
    else {
      const host = spec.hosts?.[probeId] || "any";
      const why = mine.some((r) => r.result === "skip") ? "skipped" : "not run";
      pending.push(`required probe ${probeId} ${why} on ${String(artifactSha).slice(0, 12)}${host === "any" ? "" : ` (queue a verifier job on ${host})`}`);
    }
  }
  return { accept: blocked.length === 0 && pending.length === 0, blocked, pending, passed };
}
