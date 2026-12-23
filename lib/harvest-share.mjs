// #17511: a receipt file lives on the machine that harvested. The note on the card reaches every machine,
// so a seat elsewhere reads its receipts from there.
import { readReceipts, recordHarvest, run, shaMatches } from "./harvest.mjs";
import { cardRefs } from "./turn-policy.mjs";

const NOTE_RE = /^harvested ([0-9a-f]{7,40}) as ([0-9a-f]{7,40})\b/i;

export const receiptNote = ({ seat, main }) => `harvested ${seat.slice(0, 7)} as ${main.slice(0, 7)}`;

/// The cards a commit message names, first one first.
export function commitCards(dir, sha) {
  return cardRefs(run(dir, ["show", "-s", "--format=%B", sha]).out);
}

// A note is only somebody's word. It counts when the commit it names really is on the target branch.
function landed(dir, sha, target) {
  const full = run(dir, ["rev-parse", "--verify", "-q", `${sha}^{commit}`]).out;
  return full && run(dir, ["merge-base", "--is-ancestor", full, target]).ok ? full : "";
}

function receiptsIn(cards, { dir, commits, target }) {
  const found = [];
  for (const card of cards) for (const note of card?.notes || []) {
    const [, seat, main] = NOTE_RE.exec(String(note?.text || "")) || [];
    const commit = seat && commits.find(c => shaMatches(c.sha, seat) && !found.some(r => r.seat === c.sha));
    const full = commit && landed(dir, main, target);
    if (full) found.push({ seat: commit.sha, main: full, card: Number(card.id) || 0 });
  }
  return found;
}

/// Receipts for `commits` from the cards they name, then from the whole board. `get` is a signed read of the hub.
export async function sharedReceipts({ dir, project, commits, target, get }) {
  const query = encodeURIComponent(project);
  const ids = [...new Set(commits.flatMap(c => commitCards(dir, c.sha)))];
  const named = await Promise.all(ids.map(id => get(`/card?project=${query}&id=${id}`)));
  const found = receiptsIn(named.map(r => r.json?.task), { dir, commits, target });
  const open = commits.filter(c => !found.some(r => r.seat === c.sha));
  if (!open.length) return { receipts: found, unread: "" };
  const board = await get(`/tasks?project=${query}`);
  return { receipts: [...found, ...receiptsIn(board.json?.tasks || [], { dir, commits: open, target })],
    unread: board.ok ? "" : board.reason || `hub answered ${board.status}` };
}

/// Runs `sync(receipts)` again with what the hub knows when the first try refused for want of a receipt.
export async function syncWithShared({ dir, project, dryRun, sync, get }) {
  const first = sync();
  if (!first.refused) return first;
  const { receipts, unread } = await sharedReceipts({ dir, project, commits: first.unharvested, target: first.target.sha, get });
  if (!receipts.length) return { ...first, unread };
  if (!dryRun) for (const receipt of receipts) recordHarvest(project, { ...receipt, branch: first.branch, by: "hub" });
  return { ...sync([...readReceipts(project), ...receipts]), unread };
}
