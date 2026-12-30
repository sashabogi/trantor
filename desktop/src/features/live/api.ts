import type { JsonValue } from "../../shared/api/client";
import { invoke } from "@tauri-apps/api/core";
import { parseItems, record, parsePiece, type LiveMark } from "./model";
import { parseLibrary, type LibraryFilter, type LibraryPage } from "./library";
import { publishLiveSeen } from './seen';
export type LiveTransport = (args: { base: string; method: string; path: string; body: string | null }) => Promise<{ status: number; body: string }>;
export type HubLiveSettings = { enabled: boolean; keepDays: 7 | 30 | 0; phone: boolean };
export type FilePiece = { data: string; offset: number; size: number; sha256: string };
export function createLiveApi(base: string, transport: LiveTransport = args => invoke("hub_request", args)) {
  async function request(path: string, body: Partial<HubLiveSettings> | { project: string; id: string; rev?: number } | null = null): Promise<JsonValue> {
    const result = await transport({ base, method: body ? "POST" : "GET", path, body: body ? JSON.stringify(body) : null });
    if (result.status === 404) return null;
    if (result.status >= 400) throw new Error("Live could not reach the hub. Try again.");
    return JSON.parse(result.body);
  }
  const settings = async (patch: Partial<HubLiveSettings> | null = null): Promise<HubLiveSettings | null> => {
    const value = await request("/live/settings", patch);
    if (value === null) return null;
    const row = record(value);
    if ((row.enabled !== true && row.enabled !== false) || (row.phone !== true && row.phone !== false) || (row.keepDays !== 7 && row.keepDays !== 30 && row.keepDays !== 0)) throw new Error("Live settings could not be read.");
    return { enabled: row.enabled === true, phone: row.phone === true, keepDays: row.keepDays === 7 ? 7 : row.keepDays === 0 ? 0 : 30 };
  };
  return {
    settings,
    async canManage() {
      const result = await transport({ base, method: "GET", path: "/keys/usage", body: null });
      return result.status >= 200 && result.status < 300;
    },
    async list(project: string) {
      const value = await request(`/live?${new URLSearchParams({ project })}`);
      return value === null ? null : parseItems(record(value).items).filter(item => item.project === project);
    },
    async item(project: string, id: string) {
      const value = await request(`/live/item?${new URLSearchParams({ project, id })}`);
      return parseItems([record(value).item ?? null]).find(item => item.project === project && item.id === id) ?? null;
    },
    async all({ unseen = false }: { unseen?: boolean } = {}) { return request(unseen ? "/live/all?unseen=1" : "/live/all"); },
    /** What is over, newest end first, with its times and marks. Null when this hub is too old to say. */
    async finished(limit: number) {
      const value = await request(`/live/finished?limit=${limit}`);
      return value === null ? null : parseItems(record(value).items);
    },
    async seen(project: string, id: string, rev?: number) {
      const result = await request("/live/seen", { project, id, rev });
      if (record(result).ok === true && record(result).seen !== false) publishLiveSeen({ base, project, id, rev });
      return result;
    },
    /** Null when this hub has no library yet. */
    async library(project: string, { group, mark, app, q }: Partial<LibraryFilter> = {}, page = 1): Promise<LibraryPage | null> {
      const wanted = new URLSearchParams({ project, ...group && { group }, ...mark && { mark }, ...app && { app }, ...q?.trim() && { q: q.trim() }, ...page > 1 && { page: String(page) } });
      const value = await request(`/live/library?${wanted}`);
      return value === null ? null : parseLibrary(value);
    },
    /** Approves a thing or chooses its current version; null follows the newest again. Only a yes from the hub returns. */
    async mark(project: string, id: string, change: { mark: LiveMark } | { current: string | null }) {
      const result = await transport({ base, method: "POST", path: "/live/mark", body: JSON.stringify({ project, id, ...change }) });
      if (result.status === 403) throw new Error("Only a person with access to this project can do that.");
      if (result.status === 404) throw new Error("This is no longer in Live.");
      if (result.status >= 400) throw new Error("The hub did not keep it.");
    },
    async file(project: string, item: string, entry: string, offset: number, length: number): Promise<FilePiece> {
      return parsePiece(await request(`/live/file?${new URLSearchParams({ project, item, entry, offset: String(offset), length: String(length) })}`));
    },
  };
}
export type LiveApi = ReturnType<typeof createLiveApi>;
