// Where the cards stand and how the links run between them (#19034). Rows are centred; a link runs in the strips
// between rows and, past a row, through one of its gaps, so it never lies behind a card or through a group's name.
import { KIND_TITLE, KINDS, type Joined, type MapPart, type PartKind } from "./model";

export type CardSize = "small" | "medium" | "large";
/** Zoom changes how much room a card takes, never the size of its words. */
export const CARD = {
  small: { w: 212, h: 102, lines: 3, room: 78, gapX: 28, gapY: 44 },
  medium: { w: 236, h: 126, lines: 3, room: 88, gapX: 36, gapY: 56 },
  large: { w: 290, h: 132, lines: 3, room: 112, gapX: 52, gapY: 72 },
} as const satisfies Record<CardSize, { w: number; h: number; lines: number; room: number; gapX: number; gapY: number }>;
export const LABEL = 24, EDGE = 24;
/** Wide enough for a group's name in any of our fonts. */
const nameWidth = (kind: PartKind) => KIND_TITLE[kind].length * 7 + 14;

export type Placed = { id: string; x: number; y: number; w: number; h: number; row: number; named: number };
export type BandLabel = { kind: PartKind; x: number; y: number };
export type MapLayout = { w: number; h: number; cards: Placed[]; labels: BandLabel[]; size: CardSize; gapY: number };

type Band = { kind: PartKind; parts: MapPart[] };
type Row = { bands: Band[]; count: number };

const colsFor = (size: CardSize, width: number) =>
  Math.max(1, Math.min(6, Math.floor((width - 2 * EDGE + CARD[size].gapX) / (CARD[size].w + CARD[size].gapX))));

function rowsFor(parts: MapPart[], cols: number): Row[] {
  const rows: Row[] = [];
  for (const kind of KINDS) {
    const own = parts.filter(p => p.kind === kind), lines = Math.ceil(own.length / cols);
    // Eleven cards in three rows stand 4, 4, 3: never a full row above a single card.
    for (let line = 0, at = 0; line < lines; line++) {
      const count = Math.ceil((own.length - at) / (lines - line));
      rows.push({ bands: [{ kind, parts: own.slice(at, at + count) }], count });
      at += count;
    }
  }
  return rows;
}

/** Two short rows become one while the map is taller than its window. */
function fold(rows: Row[], cols: number, most: number): Row[] {
  const out = [...rows];
  while (out.length > most) {
    let best = -1;
    for (let i = 0; i + 1 < out.length; i++) {
      const sum = out[i].count + out[i + 1].count;
      if (sum <= cols && (best < 0 || sum < out[best].count + out[best + 1].count)) best = i;
    }
    if (best < 0) break;
    out.splice(best, 2, { bands: [...out[best].bands, ...out[best + 1].bands], count: out[best].count + out[best + 1].count });
  }
  return out;
}

export function layoutMap(parts: MapPart[], links: Joined[], width: number, height: number, chosen: CardSize | null): MapLayout {
  const heightOf = (size: CardSize, rows: number) => 2 * EDGE + rows * (CARD[size].h + LABEL) + (rows - 1) * (CARD[size].gapY - LABEL);
  const plan = (size: CardSize) => {
    const cols = colsFor(size, width);
    const most = Math.max(1, Math.floor((height - 2 * EDGE + CARD[size].gapY - LABEL) / (CARD[size].h + CARD[size].gapY)));
    return { size, cols, rows: fold(rowsFor(parts, cols), cols, most) };
  };
  const fits = (p: ReturnType<typeof plan>) => heightOf(p.size, p.rows.length) <= height;
  const large = plan("large"), medium = plan("medium"), small = plan("small");
  const { size, cols, rows } = chosen ? plan(chosen) : fits(large) && large.cols > 1 ? large : fits(medium) ? medium : fits(small) ? small : medium;
  const card = CARD[size], w = Math.max(width, 2 * EDGE + cols * card.w + (cols - 1) * card.gapX);
  // Room left over goes between the rows first, then around them.
  const spare = Math.max(0, height - heightOf(size, rows.length)), wider = rows.length > 1 ? Math.min(36, spare / rows.length) : 0;
  const top = EDGE + LABEL + Math.min(40, (spare - wider * (rows.length - 1)) / 2);
  const near = new Map<string, string[]>(parts.map(p => [p.id, []]));
  for (const l of links) { near.get(l.from)?.push(l.to); near.get(l.to)?.push(l.from); }
  const xs = new Map<string, number>();
  const stand = (row: Row) => {
    const left = (w - row.count * card.w - (row.count - 1) * card.gapX) / 2;
    row.bands.flatMap(b => b.parts).forEach((p, i) => xs.set(p.id, Math.round(left + i * (card.w + card.gapX))));
  };
  const wish = (id: string) => {
    const known = (near.get(id) ?? []).flatMap(other => xs.get(other) ?? []);
    return known.length ? known.reduce((a, b) => a + b, 0) / known.length : xs.get(id) ?? 0;
  };
  rows.forEach(stand);
  // Within its group a card moves towards what it is linked with; twice, so upper rows follow lower ones too.
  const ordered = rows.map(row => ({ ...row, bands: row.bands.map(b => ({ ...b })) }));
  for (let pass = 0; pass < 2; pass++) for (const row of ordered) {
    for (const band of row.bands) {
      const wished = new Map(band.parts.map(p => [p.id, wish(p.id)]));
      band.parts = [...band.parts].sort((a, b) => (wished.get(a.id) ?? 0) - (wished.get(b.id) ?? 0));
    }
    stand(row);
  }
  const cards: Placed[] = [], labels: BandLabel[] = [], named = new Set<PartKind>();
  ordered.forEach((row, r) => {
    const y = Math.round(top + r * (card.h + card.gapY + wider));
    for (const band of row.bands) {
      const news = !named.has(band.kind);
      named.add(band.kind);
      band.parts.forEach((p, i) => cards.push({ id: p.id, x: xs.get(p.id) ?? 0, y, w: card.w, h: card.h, row: r, named: news && i === 0 ? Math.min(card.w - 40, nameWidth(band.kind)) : 0 }));
      if (news) labels.push({ kind: band.kind, x: xs.get(band.parts[0].id) ?? 0, y: y - LABEL });
    }
  });
  return { w, h: Math.max(height, heightOf(size, rows.length)), cards, labels, size, gapY: card.gapY + wider };
}

type Point = readonly [number, number];
export type Route = { link: Joined; d: string; end: Point; heading: "up" | "down" };

const RADIUS = 9;
function rounded(points: Point[]): string {
  const p = points.filter((q, i) => {
    const a = points[i - 1], b = points[i + 1];
    if (a && a[0] === q[0] && a[1] === q[1]) return false;
    return !(a && b && ((a[0] === q[0] && q[0] === b[0]) || (a[1] === q[1] && q[1] === b[1])));
  });
  let d = `M${p[0][0]} ${p[0][1]}`;
  for (let i = 1; i < p.length - 1; i++) {
    const [a, b, c] = [p[i - 1], p[i], p[i + 1]];
    const before = Math.hypot(b[0] - a[0], b[1] - a[1]), after = Math.hypot(c[0] - b[0], c[1] - b[1]), r = Math.min(RADIUS, before / 2, after / 2);
    d += `L${b[0] - (b[0] - a[0]) / before * r} ${b[1] - (b[1] - a[1]) / before * r}Q${b[0]} ${b[1]} ${b[0] + (c[0] - b[0]) / after * r} ${b[1] + (c[1] - b[1]) / after * r}`;
  }
  const last = p[p.length - 1];
  return `${d}L${last[0]} ${last[1]}`;
}

const APART = 6, CLEAR = 8;
/** Ways through each row: the gaps between its cards and the room beside them, each line a few pixels from the last. */
function passages(layout: MapLayout) {
  const rows = new Map<number, Placed[]>();
  for (const c of layout.cards) rows.set(c.row, [...rows.get(c.row) ?? [], c]);
  const open = new Map([...rows].map(([row, cards]) => {
    const sorted = [...cards].sort((a, b) => a.x - b.x), edges = [8 - CLEAR, ...sorted.flatMap(c => [c.x, c.x + c.w]), layout.w - 8 + CLEAR];
    const gaps: Point[] = [];
    for (let i = 0; i < edges.length; i += 2) if (edges[i + 1] - edges[i] > 2 * CLEAR) gaps.push([edges[i] + CLEAR, edges[i + 1] - CLEAR]);
    return [row, gaps] as const;
  }));
  const taken = new Map<number, number[]>();
  return (row: number, from: number, to: number): number => {
    const gaps = open.get(row) ?? [], used = taken.get(row) ?? [];
    let best = from, cost = Infinity;
    for (const [lo, hi] of gaps) {
      const x = Math.min(hi, Math.max(lo, from));
      for (let step = 0; step * APART <= hi - lo; step++) for (const at of [x - step * APART, x + step * APART]) {
        if (at < lo || at > hi) continue;
        const way = Math.abs(at - from) + Math.abs(at - to);
        if (way >= cost) continue;
        const price = way + (used.some(u => Math.abs(u - at) < APART - 1) ? 400 : 0);
        if (price < cost) { cost = price; best = at; }
      }
    }
    taken.set(row, [...used, best]);
    return best;
  };
}

export function routeLinks(layout: MapLayout, links: Joined[]): Route[] {
  const at = new Map(layout.cards.map(c => [c.id, c])), free = layout.gapY - LABEL, pass = passages(layout);
  const known = links.flatMap(link => { const a = at.get(link.from), b = at.get(link.to); return a && b && a !== b ? [{ link, a, b }] : []; });
  // Ends spread over a card's edge in the order of where they go; above a card they keep clear of a group's name.
  const sides = new Map<string, { card: Placed; top: boolean; ends: { key: string; toX: number }[] }>();
  known.forEach(({ a, b }, i) => {
    for (const [me, other, end] of [[a, b, "out"], [b, a, "in"]] as const) {
      const top = me.row > other.row, id = `${me.id} ${top}`, side = sides.get(id) ?? { card: me, top, ends: [] };
      side.ends.push({ key: `${i} ${end}`, toX: other.x });
      sides.set(id, side);
    }
  });
  const ports = new Map<string, number>();
  for (const { card, top, ends } of sides.values()) {
    const from = card.x + (top ? card.named : 0), room = card.x + card.w - from;
    ends.sort((p, q) => p.toX - q.toX).forEach((p, i) => ports.set(p.key, Math.round(from + room * (i + 1) / (ends.length + 1))));
  }
  const bottoms = new Map<number, number>(), lanes = new Map<number, number>();
  for (const c of layout.cards) bottoms.set(c.row, c.y + c.h);
  /** A line's own height in the strip under a row, above the names of the next one. */
  const strip = (row: number) => {
    const n = lanes.get(row) ?? 0, each = Math.max(1, Math.floor((free / 2 - 5) / 4)), side = n % (2 * each + 1);
    lanes.set(row, n + 1);
    return Math.round((bottoms.get(row) ?? 0) + free / 2 + (side % 2 ? 1 : -1) * Math.ceil(side / 2) * 4);
  };
  return known.map(({ link, a, b }, i) => {
    const ax = ports.get(`${i} out`) ?? a.x, bx = ports.get(`${i} in`) ?? b.x;
    if (a.row === b.row) {
      const y = strip(a.row);
      return { link, d: rounded([[ax, a.y + a.h], [ax, y], [bx, y], [bx, b.y + b.h]]), end: [bx, b.y + b.h], heading: "up" };
    }
    const down = a.row < b.row, top = down ? a : b, low = down ? b : a, start = down ? ax : bx, goal = down ? bx : ax;
    const points: Point[] = [[start, top.y + top.h]];
    let x = start;
    for (let row = top.row; row < low.row; row++) {
      const next = row + 1 === low.row ? goal : pass(row + 1, x, goal);
      if (next !== x) { const y = strip(row); points.push([x, y], [next, y]); }
      x = next;
    }
    points.push([goal, low.y]);
    if (!down) points.reverse();
    return { link, d: rounded(points), end: points[points.length - 1], heading: down ? "down" : "up" };
  });
}
