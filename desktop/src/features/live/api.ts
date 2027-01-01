import type { JsonValue } from "../../shared/api/client";
import { invoke } from "@tauri-apps/api/core";
import { parseItems, record, parsePiece, numberOf, textOf, type LiveMark, type PutAwayReason, type StoredLiveAnswer } from "./model";
import { parseLibrary, parseTidyPreview, type LibraryFilter, type LibraryPage, type TidyPreview } from "./library";
import { publishLiveSeen } from './seen';
export type LiveTransport = (args: { base: string; method: string; path: string; body: string | null }) => Promise<{ status: number; body: string }>;
export type HubLiveSettings = { enabled: boolean; keepDays: 7 | 30 | 0; phone: boolean; autoPutAway?: boolean };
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
    const parsed: HubLiveSettings = { enabled: row.enabled === true, phone: row.phone === true, keepDays: row.keepDays === 7 ? 7 : row.keepDays === 0 ? 0 : 30 };
    if (row.autoPutAway === true || row.autoPutAway === false) parsed.autoPutAway = row.autoPutAway;
    return parsed;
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
    async putAway(project: string, id: string, reason: PutAwayReason = "put_away") {
      const result = await transport({ base, method: "POST", path: "/live/put-away", body: JSON.stringify({ project, id, reason }) });
      if (result.status === 404) return null;
      if (result.status === 403) throw new Error("Only a person or the project orchestrator can put this away.");
      if (result.status >= 400) throw new Error("Could not put this away. Try again.");
      return parseItems([record(JSON.parse(result.body)).item ?? null])[0] ?? null;
    },
    async bringBack(project: string, id: string) {
      const result = await transport({ base, method: "POST", path: "/live/bring-back", body: JSON.stringify({ project, id }) });
      if (result.status === 404) return null;
      if (result.status === 403) throw new Error("Only a person or the project orchestrator can bring this back.");
      if (result.status >= 400) throw new Error("Could not bring this back. Try again.");
      return parseItems([record(JSON.parse(result.body)).item ?? null])[0] ?? null;
    },
    async done(q = "", project = "") {
      const params = new URLSearchParams();
      if (q.trim()) params.set("q", q.trim());
      if (project.trim()) params.set("project", project.trim());
      const query = params.toString();
      const value = await request(query ? `/live/done?${query}` : "/live/done");
      if (value === null) return null;
      const row = record(value);
      return { items: parseItems(row.items), total: numberOf(row.total), hasNew: row.hasNew === true ? true : row.hasNew === false ? false : undefined };
    },
    async tidyPreview(): Promise<TidyPreview | null> {
      const value = await request("/live/tidy");
      return value === null ? null : parseTidyPreview(value);
    },
    async tidyApply(keep: { project: string; id: string }[] = []) {
      const result = await transport({ base, method: "POST", path: "/live/tidy", body: JSON.stringify(keep.length ? { keep } : {}) });
      if (result.status === 404) return null;
      if (result.status === 403) throw new Error("Only a person can tidy up Live.");
      if (result.status >= 400) throw new Error("Could not tidy up Live. Try again.");
      const row = record(JSON.parse(result.body));
      return { batchId: textOf(row.batchId), count: numberOf(row.count) };
    },
    async tidyUndo(batchId: string) {
      const result = await transport({ base, method: "POST", path: "/live/tidy/undo", body: JSON.stringify({ batchId }) });
      if (result.status === 404) return null;
      if (result.status >= 400) throw new Error("Could not undo. Try again.");
      const row = record(JSON.parse(result.body));
      return { count: numberOf(row.count) };
    },
    async chatSent(project: string, text: string, requestId?: string) {
      const payload = requestId ? { project, text, requestId } : { project, text };
      const result = await transport({ base, method: "POST", path: "/live/chat-sent", body: JSON.stringify(payload) });
      return result.status >= 200 && result.status < 300;
    },
    /** #19542: stores the composed answer on the item. Null on an older hub without the route: the message alone went out. */
    async answer(project: string, id: string, answer: StoredLiveAnswer) {
      const result = await transport({ base, method: "POST", path: "/live/answer", body: JSON.stringify({ project, id, answer }) });
      if (result.status === 404) return null;
      if (result.status === 403) throw new Error("Only a person with access to this project can answer this.");
      if (result.status >= 400) throw new Error("The hub did not keep the answer.");
      return parseItems([record(JSON.parse(result.body)).item ?? null])[0] ?? null;
    },
    /** Answers the open ask on the item's card with the same text, so the question settles for everyone. */
    async answerAsk(project: string, to: string, re: number, text: string) {
      const from = await invoke<string>("identity_name", { base });
      const result = await transport({ base, method: "POST", path: "/send", body: JSON.stringify({ from, to, re, text, project }) });
      if (result.status >= 400) throw new Error("The ask could not be answered.");
      return true;
    },
    async file(project: string, item: string, entry: string, offset: number, length: number): Promise<FilePiece> {
      return parsePiece(await request(`/live/file?${new URLSearchParams({ project, item, entry, offset: String(offset), length: String(length) })}`));
    },
  };
}
export type LiveApi = ReturnType<typeof createLiveApi>;
