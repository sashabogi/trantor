import { z } from "zod";
import type { ProjectLogo } from "./api/projectLogo";

const picture = z.object({
  data: z.string().max(128 * 1024).regex(/^[A-Za-z0-9+/]+={0,2}$/),
  unclaimed: z.boolean().optional(),
  etag: z.string().max(128).optional(),
  hash: z.string().max(128), mode: z.enum(["chosen", "found"]), source: z.string().max(240),
  fingerprint: z.array(z.number().int().min(0).max(255)).length(1024).optional(),
});
const key = (project: string) => `trantor.project-logo.${project}`;

export function savedPicture(project: string): ProjectLogo | null {
  try {
    const value = picture.safeParse(JSON.parse(localStorage.getItem(key(project)) || "null"));
    return value.success ? value.data : null;
  } catch { return null; }
}

export function savePicture(project: string, logo: ProjectLogo | null) {
  try {
    if (logo) localStorage.setItem(key(project), JSON.stringify(logo));
    else localStorage.removeItem(key(project));
  } catch { /* A full or disabled browser store must not hide an in-memory picture. */ }
}

export function samePicture(a: ProjectLogo, b: ProjectLogo): boolean {
  if (a.hash === b.hash) return true;
  const left = a.fingerprint, right = b.fingerprint;
  if (left?.length !== 1024 || right?.length !== 1024) return false;
  // Native fingerprints preserve colour and shape, with margins and uniform plates removed.
  // 8% RMSE tolerates resize/export noise but separates different colours and drawn marks.
  let squared = 0;
  for (let i = 0; i < left.length; i++) squared += (left[i] - right[i]) ** 2;
  return Math.sqrt(squared / left.length) / 255 < 0.08;
}
