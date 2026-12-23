// Where a request's project comes from, by the names the access table uses.
import { namedRequest } from "./requests.mjs";

const suffix = session => session.includes(":") ? session.slice(session.lastIndexOf(":") + 1) : "";

export function createProjectSources({ state, canon }) {
  const declared = ({ q, b }) => canon(String(b?.project || q?.project || "").slice(0, 80));
  const byId = (rows, { q, b }) => (rows || []).find(entry => entry.id === Number(b?.id ?? q?.id));
  const card = request => byId(state.tasks, request);
  const prompt = request => byId(state.sessionPrompts, request);
  const sources = {
    none: () => "",
    declared,
    path: ({ path }) => { try { return canon(decodeURIComponent(path.split("/")[2])); } catch { return ""; } },
    // Rows named only by id are judged by the project they belong to, never by the one the caller names.
    card: request => card(request)?.project || "",
    // A missing card has no project to authorize; admit its declared project only to return 404.
    "card or declared": request => { const found = card(request); return found ? found.project || "" : canon(request.b?.project || ""); },
    proposal: request => byId(state.proposals, request)?.project || "",
    "stored request": ({ b }) => namedRequest(state, b ?? {})?.project || "",
    prompt: request => prompt(request)?.project || "",
    "prompt or declared": request => { const found = prompt(request); return found ? found.project || "" : declared(request); },
    sender: ({ b }) => {
      const from = String(b?.from || "");
      return canon(String(b?.project || state.peers[from]?.project || suffix(from)).slice(0, 80));
    },
    session: ({ q, b }) => {
      const session = String(b?.session || q?.session || "");
      return canon(b?.project || q?.project || state.peers[session]?.project || suffix(session));
    },
    warning: ({ b }) => (state.events || []).find(event => event.id === Number(b?.eventId) && event.type === "overseer.warn")?.project || "",
    "merge target": ({ b }) => canon(String(b?.to || b?.from || "").slice(0, 80)),
    recipient: ({ b }) => {
      const to = String(b?.to || "");
      if (!to || to === "all") return "";
      return canon(to.startsWith("person:") ? String(b.project || "") : state.peers[to]?.project || suffix(to));
    },
    // An invite gives access to the projects its scopes name; a wildcard scope names none.
    scopes: ({ b }) => (Array.isArray(b?.scopes) ? b.scopes : []).map(s => canon(String(s?.project || ""))).find(p => p && p !== "*") || "",
  };
  return (source, request) => sources[source](request);
}
