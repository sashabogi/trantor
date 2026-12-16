import { asString } from "../lib/decode.mjs";

export const CAPTURE_KEY_TTL = 30 * 24 * 60 * 60 * 1000;
export function captureKey(value) {
  const key = asString(value) || "";
  return /^capture:[^\s\x00-\x1f]+$/.test(key) && key.length <= 512 ? key : "";
}

export function findCapture(state, project, kind, key, now) {
  if (!key) return null;
  return state.projectMeta[project]?.captureKeys?.find(entry => entry.kind === kind && entry.key === key && now - entry.ts < CAPTURE_KEY_TTL) ?? null;
}

export function rememberCapture(state, project, kind, key, id, now) {
  if (!key) return;
  const meta = state.projectMeta[project] ?? {};
  const retained = (meta.captureKeys ?? []).filter(entry => now - entry.ts < CAPTURE_KEY_TTL);
  state.projectMeta[project] = { ...meta, captureKeys: [...retained, { kind, key, id, ts: now }] };
}
