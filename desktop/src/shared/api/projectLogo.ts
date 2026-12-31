import { invoke } from "@tauri-apps/api/core";

export type ProjectLogo = { data: string; hash: string; mode: "chosen" | "found"; source: string; fingerprint?: number[]; etag?: string; unclaimed?: boolean };
type Request = <T, P = never>(method: string, path: string, payload?: P) => Promise<T>;
export const LOGO_HUB_UPDATE_MESSAGE = "Update the hub before changing this project's logo.";
export class ProjectLogoUnavailableError extends Error {
  constructor() { super(LOGO_HUB_UPDATE_MESSAGE); }
}
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: Promise rejections can be any value; only a checked Error with this endpoint and status is translated.
function logoRequestError(error: unknown): never {
  if (error instanceof Error && /^(GET|POST) \/project-logo\?\S+ → 404(?:[: ]|$)/.test(error.message)) {
    throw new ProjectLogoUnavailableError();
  }
  throw error;
}
export function createProjectLogoApi(request: Request) {
  return {
    get: (project: string, previous?: ProjectLogo | null) => {
      const query = previous?.etag ? `&etag=${encodeURIComponent(previous.etag)}` : "";
      return request<{ logo?: ProjectLogo | null; etag?: string; unchanged?: boolean }>("GET", `/project-logo?project=${encodeURIComponent(project)}${query}`)
        .catch(logoRequestError).then(r => r.unchanged ? previous || null : r.logo ? { ...r.logo, etag: r.etag } : null);
    },
    set: (project: string, logo: ProjectLogo | { mode: "automatic" }) =>
      request<{ logo: ProjectLogo | null; etag?: string }, typeof logo>("POST", `/project-logo?project=${encodeURIComponent(project)}`, logo).catch(logoRequestError).then(r => r.logo ? { ...r.logo, etag: r.etag } : null),
  };
}
export const findProjectLogo = (project: string) => invoke<ProjectLogo | null>("project_logo", { project });
export async function chooseProjectLogo(): Promise<ProjectLogo | null> {
  const path = await invoke<string | null>("plugin:dialog|open", { options: {
    title: "Choose picture", directory: false, multiple: false,
    filters: [{ name: "Pictures", extensions: ["png", "jpg", "jpeg", "webp", "svg", "ico", "icns"] }],
  } });
  return path ? invoke<ProjectLogo>("project_logo_prepare", { path }) : null;
}
