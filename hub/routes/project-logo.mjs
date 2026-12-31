import { z } from "zod";
import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { isOrchestrator } from "../project-lead.mjs";

const LIMIT = 128 * 1024;
const SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");

// Only bounded, non-animated 128px PNGs cross this boundary. Never serve SVG markup.
export function logoBytes(data) {
  const parsed = z.string().max(LIMIT).regex(/^[A-Za-z0-9+/]+={0,2}$/).safeParse(data);
  if (!parsed.success) return null;
  data = parsed.data;
  const bytes = Buffer.from(data, "base64");
  if (bytes.toString("base64") !== data || !bytes.subarray(0, 8).equals(SIGNATURE)) return null;
  let pos = 8, header = false, end = false, channels = 0;
  const chunks = [];
  while (pos + 12 <= bytes.length) {
    const size = bytes.readUInt32BE(pos), type = bytes.toString("ascii", pos + 4, pos + 8);
    if (pos + size + 12 > bytes.length || end) return null;
    const chunk = bytes.subarray(pos + 8, pos + 8 + size);
    if (!header && type !== "IHDR") return null;
    if (type === "IHDR") {
      if (header || size !== 13 || chunk.readUInt32BE(0) !== 128 || chunk.readUInt32BE(4) !== 128
        || chunk[8] !== 8 || ![2, 6].includes(chunk[9]) || chunk[10] || chunk[11] || chunk[12]) return null;
      header = true; channels = chunk[9] === 6 ? 4 : 3;
    } else if (type === "IDAT") chunks.push(chunk);
    else if (type === "IEND") { if (size) return null; end = true; }
    else return null; // normalizer emits no metadata or active/animated content
    pos += size + 12;
  }
  if (!end || pos !== bytes.length || !chunks.length) return null;
  try {
    const stride = 128 * channels + 1;
    const pixels = inflateSync(Buffer.concat(chunks), { maxOutputLength: stride * 128 });
    if (pixels.length !== stride * 128) return null;
    for (let y = 0; y < 128; y++) if (pixels[y * stride] > 4) return null;
  } catch { return null; }
  return bytes;
}

function canWrite(ctx, auth, project) {
  if (!auth?.ok || !ctx.scopeAllows(auth.identity, project, "write")) return false;
  if (ctx.scopeAllows(auth.identity, project, "owner")) return true;
  return Object.entries(ctx.state.peers || {}).some(([session, peer]) =>
    peer.pubkey === auth.identity.pubkey && isOrchestrator(ctx, project, session));
}

const currentLogo = row => {
  const logo = row?.chosen || row?.automatic;
  if (!logo) return null;
  return row.chosen || row.finder ? logo : { ...logo, unclaimed: true };
};
const etagFor = logo => createHash("sha256").update(JSON.stringify(logo)).digest("hex");

async function saveLogo(ctx, res, project, change) {
  try {
    const row = await ctx.projectLogos.update(project, change);
    const logo = currentLogo(row);
    ctx.pushEventToStreams?.({ ts: ctx.now(), type: "project-logo", project });
    return ctx.json(res, 200, { logo, etag: etagFor(logo) });
  } catch { return ctx.json(res, 503, { error: "Could not save the picture. Try again." }); }
}

export async function routeProjectLogo({ req, res, q, P, auth, ctx }) {
  if (P !== "/project-logo") return false;
  const project = ctx.canon(q.project || "");
  if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,119}$/.test(project)
    || ["__proto__", "constructor", "prototype"].includes(project)) return ctx.json(res, 400, { error: "project required" });
  if (!auth?.ok || !ctx.scopeAllows(auth.identity, project, "read")) return ctx.json(res, 403, { error: "project membership required" });
  const current = currentLogo(await ctx.projectLogos.read(project));
  if (req.method === "GET") {
    const revision = etagFor(current);
    const etag = `"${revision}"`;
    res.setHeader("ETag", etag);
    res.setHeader("Cache-Control", "private, no-cache");
    if (req.headers["if-none-match"] === etag) { res.writeHead(304); res.end(); return true; }
    if (q.etag === revision) return ctx.json(res, 200, { unchanged: true, etag: revision });
    return ctx.json(res, 200, { logo: current, etag: revision });
  }
  if (req.method !== "POST") return ctx.json(res, 405, { error: "method not allowed" });
  if (!canWrite(ctx, auth, project)) return ctx.json(res, 403, { error: "project owner or orchestrator required" });
  const input = await ctx.body(req, LIMIT + 8192);
  if (!input || JSON.stringify(input).length > LIMIT + 8192) return ctx.json(res, 413, { error: "picture too large" });
  if (input.mode === "automatic") return saveLogo(ctx, res, project, row => ({ ...row, chosen: null }));
  if (!["chosen", "found"].includes(input.mode)) return ctx.json(res, 400, { error: "invalid picture mode" });
  const bytes = logoBytes(input.data);
  if (!bytes) return ctx.json(res, 400, { error: "expected a 128px PNG" });
  const parsedFingerprint = z.array(z.number().int().min(0).max(255)).length(1024).optional().safeParse(input.fingerprint);
  if (!parsedFingerprint.success) return ctx.json(res, 400, { error: "invalid picture fingerprint" });
  const fingerprint = parsedFingerprint.data;
  const hash = createHash("sha256").update(bytes).digest("hex");
  const source = z.string().max(240).catch("").parse(input.source);
  const logo = { data: input.data, hash, mode: input.mode, source };
  if (fingerprint) logo.fingerprint = fingerprint;
  const finder = createHash("sha256").update(auth.identity.pubkey).digest("hex");
  return saveLogo(ctx, res, project, previous => {
    const row = previous || { version: 1, automatic: null, chosen: null, finder: null };
    if (input.mode === "chosen") return { ...row, chosen: logo };
    if (row.chosen || (row.finder && row.finder !== finder)) return row;
    // An old picture has no recorded finder. Only the matching source can claim it.
    if (!row.finder && row.automatic && row.automatic.hash !== hash) return row;
    return { ...row, automatic: logo, finder };
  });
}
