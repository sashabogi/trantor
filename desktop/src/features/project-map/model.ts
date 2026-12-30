// The project map (#19034): schema 1, written by the engine (#19033), and what the screen derives from it.
export type PartKind = "app" | "server" | "library" | "tool" | "data" | "outside";
export type LinkKind = "uses" | "calls" | "stores";
export type MapPart = {
  id: string; name: string; kind: PartKind; summary: string; short?: string; files: number | null; lines: number | null;
  languages: { name: string; share: number }[]; parent: string | null; changed: number;
};
export type MapFile = { path: string; part: string; name: string; summary: string };
export type MapLink = { from: string; to: string; kind: LinkKind; count: number; examples: { from: string; to: string; line: number | null }[] };
export type MapFlow = { id: string; title: string; steps: { from: string; to: string; text: string }[] };
export type MapChange = { title: string; text: string; at: string; commits: string[]; files: string[] };
export type ProjectMap = {
  schema: string; project: string; madeAt: string; commit: string; summary: string;
  stats: { files: number | null; lines: number | null; routes: number | null };
  parts: MapPart[]; files: MapFile[]; links: MapLink[]; flows: MapFlow[]; recent: MapChange[];
  missing: { part: string | null; why: string }[];
};

/** Ways in on top, what they stand on below: the order a person reads the map in. */
export const KINDS: readonly PartKind[] = ["app", "tool", "server", "library", "data", "outside"];
export const KIND_TITLE = {
  app: "What people use", tool: "Tools", server: "In the background", library: "Building blocks",
  data: "Where things are kept", outside: "From outside",
} as const satisfies Record<PartKind, string>;
export const KIND_ONE = {
  app: "App", tool: "Tool", server: "Server", library: "Building block", data: "Storage", outside: "Service from outside",
} as const satisfies Record<PartKind, string>;

/** What stands where a part or a file has no text: big projects leave some out, a running map has them still to come. */
export const NO_SUMMARY = "Not described yet";
/** A map is there while its run goes on, or after that was cut: what it lacks is still to come, not unknowable. */
export type MapRun = "making" | "stopped" | null;

export type Joined = { from: string; to: string; count: number; kinds: LinkKind[] };
export type MapIndex = {
  map: ProjectMap;
  part: Map<string, MapPart>;
  children: Map<string | null, MapPart[]>;
  filesOf: Map<string, MapFile[]>;
  file: Map<string, MapFile>;
  /** How many files of a part, with all inside it, the last changes touched. */
  changed: Map<string, number>;
};

export function indexMap(map: ProjectMap): MapIndex {
  const part = new Map(map.parts.map(p => [p.id, p]));
  // Something a link names but the map doesn't describe still stands on it, under the only name there is.
  for (const id of map.links.flatMap(l => [l.from, l.to])) if (!part.has(id)) part.set(id, { id, name: id, kind: "outside", summary: "", files: null, lines: null, languages: [], parent: null, changed: 0 });
  const children = new Map<string | null, MapPart[]>();
  for (const p of part.values()) {
    const parent = p.parent !== null && part.has(p.parent) ? p.parent : null;
    children.set(parent, [...children.get(parent) ?? [], p]);
  }
  const filesOf = new Map<string, MapFile[]>();
  for (const f of map.files) {
    const list = filesOf.get(f.part);
    if (list) list.push(f); else filesOf.set(f.part, [f]);
  }
  const file = new Map(map.files.map(f => [f.path, f])), changed = new Map<string, number>();
  const index: MapIndex = { map, part, children, filesOf, file, changed };
  for (const path of new Set(map.recent.flatMap(c => c.files))) {
    const own = file.get(path);
    if (own) for (const p of trail(index, own.part)) changed.set(p.id, (changed.get(p.id) ?? 0) + 1);
  }
  return index;
}

/** From the outermost part down to `id`; empty for the whole project. */
export function trail(index: MapIndex, id: string | null): MapPart[] {
  const out: MapPart[] = [];
  for (let at = id; at !== null;) {
    const p = index.part.get(at);
    if (!p || out.includes(p)) break;
    out.unshift(p);
    at = p.parent;
  }
  return out;
}

/** The part on this level that `id` belongs to, or null when it lies elsewhere. */
export function onLevel(index: MapIndex, level: string | null, id: string): string | null {
  const path = trail(index, id);
  if (level === null) return path[0]?.id ?? null;
  const at = path.findIndex(p => p.id === level);
  return at < 0 ? null : path[at + 1]?.id ?? null;
}

/** Links between the parts of one level, summed up from everything inside them. */
export function linksOn(index: MapIndex, level: string | null): Joined[] {
  const sums = new Map<string, Joined>(), home = new Map<string, string | null>();
  const at = (id: string) => {
    const known = home.get(id);
    if (known !== undefined) return known;
    const found = onLevel(index, level, id);
    home.set(id, found);
    return found;
  };
  for (const link of index.map.links) {
    const from = at(link.from), to = at(link.to);
    if (from === null || to === null || from === to) continue;
    const key = `${from}\n${to}`, sum = sums.get(key);
    if (!sum) { sums.set(key, { from, to, count: link.count, kinds: [link.kind] }); continue; }
    sum.count += link.count;
    if (!sum.kinds.includes(link.kind)) sum.kinds.push(link.kind);
  }
  return [...sums.values()];
}

/** Who this part leans on and who leans on it: next to it on its own level, or outside its parent. */
export function neighbours(index: MapIndex, id: string) {
  const own = trail(index, id), inside = (other: string) => trail(index, other).some(p => p.id === id);
  // The other side is named at the level where the two paths part.
  const named = (other: string) => {
    const path = trail(index, other);
    let i = 0;
    while (i < path.length && i < own.length && path[i].id === own[i].id) i++;
    return (path[i] ?? path[path.length - 1])?.id ?? other;
  };
  const uses = new Map<string, Joined>(), usedBy = new Map<string, Joined>();
  const add = (sums: Map<string, Joined>, key: string, from: string, to: string, link: MapLink) => {
    const sum = sums.get(key);
    if (!sum) { sums.set(key, { from, to, count: link.count, kinds: [link.kind] }); return; }
    sum.count += link.count;
    if (!sum.kinds.includes(link.kind)) sum.kinds.push(link.kind);
  };
  for (const link of index.map.links) {
    const a = inside(link.from), b = inside(link.to);
    if (a === b) continue;
    if (a) add(uses, named(link.to), id, named(link.to), link);
    else add(usedBy, named(link.from), named(link.from), id, link);
  }
  const most = (sums: Map<string, Joined>) => [...sums.values()].sort((x, y) => y.count - x.count);
  return { uses: most(uses), usedBy: most(usedBy) };
}

/** A change's text without its title in front, which stands right above it. */
export function changeText({ title, text }: MapChange): string {
  const rest = title && text.startsWith(title) ? text.slice(title.length).replace(/^[.!?]?\s+/, "") : text;
  return rest === title ? "" : rest;
}
export const changeTitle = ({ title }: MapChange) => title.charAt(0).toUpperCase() + title.slice(1);

/** The last changes that touched a file of this part, or of anything inside it. */
export function changesIn(index: MapIndex, id: string): MapChange[] {
  return index.map.recent.filter(change => change.files.some(path => {
    const file = index.file.get(path);
    return file !== undefined && trail(index, file.part).some(p => p.id === id);
  }));
}

export const missingIn = (index: MapIndex, id: string | null) =>
  index.map.missing.filter(m => id === null || m.part === id);

const NUMBER = new Intl.NumberFormat("en-US");
export const counted = (n: number, one: string, many = `${one}s`) => `${NUMBER.format(n)} ${n === 1 ? one : many}`;

const PASSIVE = { uses: "used", calls: "called", stores: "filled" } as const satisfies Record<LinkKind, string>;
const VERB = { uses: "uses", calls: "calls", stores: "fills" } as const satisfies Record<LinkKind, string>;
/** "3 of 5 files changed", or how much there is. */
export function sizeText(part: MapPart, changed: number): string {
  if (!part.files) return changed ? `${counted(changed, "file")} changed` : "";
  return changed ? `${NUMBER.format(changed)} of ${counted(part.files, "file")} changed` : counted(part.files, "file");
}
/** A card says one whole thought: the first sentence, else the short form, else the sentence up to a natural stop. */
export function cardText(part: MapPart, room: number): string {
  const sentence = /^.*?[.!?](?=\s|$)/s.exec(part.summary)?.[0] ?? part.summary;
  if (sentence.length <= room) return sentence;
  // A short form that was cut itself is no better than our own cut.
  if (part.short && part.short.length <= room && !part.short.endsWith("…")) return part.short;
  const whole = (at: number) => !/\([^)]*$/.test(sentence.slice(0, at));
  const stops = [...sentence.matchAll(/[;:,]\s|\s\(/g)].map(m => m.index).filter(at => at >= 24 && at <= room && whole(at));
  return stops.length ? `${sentence.slice(0, stops[stops.length - 1])}.` : sentence;
}

/** What the part named beside it does ("uses and calls it in 12 places") or gets ("used in 3 places"). */
export function linkText(link: Joined, passive: boolean): string {
  const words = (["uses", "calls", "stores"] as const).filter(k => link.kinds.includes(k)).map(k => (passive ? PASSIVE : VERB)[k]);
  return `${words.join(" and ")} ${passive ? "" : "it "}in ${counted(link.count, "place")}`;
}

/** "Mostly Swift, some Python": shares in words, because a bar of percents tells a layman nothing. */
export function languageText(languages: MapPart["languages"]): string {
  const named = languages.filter(l => l.share > 0).sort((a, b) => b.share - a.share);
  if (!named.length) return "";
  if (named.length === 1 || named[0].share >= .97) return `Written in ${named[0].name}`;
  const rest = named.slice(1, 3).map(l => l.name).join(" and ");
  return named[0].share >= .6 ? `Mostly ${named[0].name}, some ${rest}` : `Written in ${named[0].name}, ${rest}`;
}

const CALM = 16;
/** Unpicked, a busy map draws only each part's strongest link; two directions are one line. */
export function calmLinks(links: Joined[]): Joined[] {
  const pairs = new Map<string, Joined>();
  for (const link of links) {
    const key = [link.from, link.to].sort().join("\n"), known = pairs.get(key);
    if (!known || known.count < link.count) pairs.set(key, link);
  }
  const each = [...pairs.values()].sort((a, b) => b.count - a.count);
  if (each.length <= CALM) return each;
  const seen = new Set<string>();
  return each.filter(l => { const news = !seen.has(l.from) || !seen.has(l.to); seen.add(l.from).add(l.to); return news; });
}

const MAIN = 18;
/** The parts a level opens with; the rest wait behind one card, never as empty boxes. */
export function mainParts(parts: MapPart[], links: Joined[], all: boolean, changed: MapIndex["changed"], must: readonly string[] = []) {
  if (all || parts.length <= MAIN + 2) return { shown: parts, rest: 0 };
  const weight = new Map<string, number>();
  for (const link of links) for (const id of [link.from, link.to]) weight.set(id, (weight.get(id) ?? 0) + 1);
  const score = (p: MapPart) => (weight.get(p.id) ?? 0) * 40 + Math.sqrt(p.files ?? 0) + (changed.get(p.id) ?? 0) * 5;
  const kept = new Set([...parts].sort((a, b) => score(b) - score(a)).slice(0, MAIN).map(p => p.id).concat(must));
  return { shown: parts.filter(p => kept.has(p.id)), rest: parts.filter(p => !kept.has(p.id)).length };
}
