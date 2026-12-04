// Mixed mode's centre (#14621, artboard 30 §D): the selected seat's committed changes, one hunk at a
// time, with Approve, Reject and Ask. Nothing here merges or edits: approvals live on the hub and
// `trantor integrate` lands a seat only once every hunk is approved at its current tip.
import { useState } from "react";
import type { Card, HubClient, ReviewAction, ReviewDecisionInput, ReviewHunk, SeatReview } from "../../../shared/api/client";
import { Button } from "../../ui/Button";
import { cardOf } from "./useWorkspaceData";
import type { SeatView } from "./seatModel";
import { decisionLabel, nextPending, reviewableSeats, type MixedReviews } from "./reviewState";

const ROW_BG = { "+": "var(--v2-diff-add)", "-": "var(--v2-diff-del)", " ": "transparent" } as const;
type Sign = keyof typeof ROW_BG;
const signOf = (line: string): Sign => (line[0] === "+" || line[0] === "-" ? line[0] : " ");

type Decide = (hunk: ReviewHunk, decision: ReviewAction, text?: string) => Promise<void>;

function HunkLines({ body }: { body: string }) {
  const lines = (body.endsWith("\n") ? body.slice(0, -1) : body).split("\n");
  return (
    <div className="min-w-0 overflow-x-auto">
      {lines.map((line, i) => (
        <div key={i} data-kind={signOf(line)} className="v2-mono flex min-w-max whitespace-pre px-3 text-v2-body leading-[19px]" style={{ background: ROW_BG[signOf(line)] }}>
          <span className="w-3 shrink-0 select-none text-[var(--v2-muted)]">{signOf(line)}</span>
          <span className="pr-4 text-[var(--v2-text-2)]">{line.slice(1)}</span>
        </div>
      ))}
    </div>
  );
}

function HunkReview({ hunk, lost, card, onDecide }: { hunk: ReviewHunk; lost: boolean; card: Card | undefined; onDecide: Decide }) {
  const [composing, setComposing] = useState<"reject" | "ask" | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const approved = hunk.decision?.action === "approve";
  const noCard = card ? null : "This seat has no open card, so a reject or question has nowhere to go";
  const run = (decision: ReviewAction, detail?: string) => {
    setBusy(true);
    setError(null);
    onDecide(hunk, decision, detail)
      .then(() => { setComposing(null); setText(""); })
      .catch(e => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  const status = decisionLabel(hunk, lost);
  return (
    <div data-hunk={hunk.id} data-decision={hunk.decision?.action ?? (lost ? "lost" : "pending")}>
      <div className="v2-mono flex min-w-0 flex-wrap items-center gap-2 border-y border-[var(--v2-edge)] bg-[var(--v2-panel-2)] px-3 py-1 text-v2-small text-[var(--v2-muted)]">
        <span className="min-w-0 flex-1 truncate" title={hunk.path}>{hunk.path}</span>
        <span data-status className={approved ? "text-[var(--v2-ok)]" : lost ? "text-[var(--v2-warn)]" : undefined}>{status}</span>
        {!approved && <Button variant="ghost" className="!px-2 !py-0.5 !text-v2-small" disabledReason={busy ? "Saving" : null} onClick={() => run("approve")}>Approve</Button>}
        <Button variant="danger" className="!px-2 !py-0.5 !text-v2-small" disabledReason={busy ? "Saving" : noCard} onClick={() => setComposing(c => (c === "reject" ? null : "reject"))}>Reject</Button>
        <Button variant="quiet" className="!px-2 !py-0.5 !text-v2-small" disabledReason={busy ? "Saving" : noCard} onClick={() => setComposing(c => (c === "ask" ? null : "ask"))}>Ask</Button>
      </div>
      {composing && card && (
        <form className="flex items-start gap-2 border-b border-[var(--v2-edge)] px-3 py-2"
          onSubmit={e => { e.preventDefault(); if (text.trim()) run(composing, text.trim()); }}>
          <textarea aria-label={composing === "reject" ? "Why reject this hunk" : "Question for the seat"} value={text} rows={2} autoFocus
            onChange={e => setText(e.target.value)}
            placeholder={composing === "reject" ? `What should change? Goes to the seat on #${card.id}` : `Your question. Blocks #${card.id} until the seat answers`}
            className="min-w-0 flex-1 resize-y rounded-md border border-[var(--v2-edge-2)] bg-[var(--v2-bg)] px-2 py-1 text-v2-body text-[var(--v2-text)]" />
          <Button type="submit" variant={composing === "reject" ? "danger" : "primary"} disabledReason={busy ? "Sending" : text.trim() ? null : "Write a note first"}>
            {composing === "reject" ? "Send reject" : "Send question"}
          </Button>
        </form>
      )}
      {error && <div role="alert" className="border-b border-[var(--v2-edge)] px-3 py-1.5 text-v2-body text-[var(--v2-bad)]">{error}</div>}
      <HunkLines body={hunk.body} />
    </div>
  );
}

function footer(review: SeatReview): string {
  const total = review.hunks.length;
  const approved = total - review.pendingCount;
  if (review.approvedTip && review.approvedTip === review.tip) return `All ${total} hunks approved at ${review.tip.slice(0, 8)} · trantor integrate will merge this seat`;
  if (review.reapprove) return `Every hunk was approved at an older commit · approve one again at ${review.tip.slice(0, 8)} to let it land`;
  return `${approved} of ${total} hunks approved · nothing lands until all are approved · base ${review.base.slice(0, 8)}`;
}

export function MixedReview({ client, project, seats, selected, cards, onFocus, state }: {
  client: HubClient; project: string; seats: SeatView[]; selected: SeatView; cards: Card[];
  onFocus: (seat: SeatView) => void; state: MixedReviews;
}) {
  const { reviews, lost, seatErrors, error, loading, refresh, setReview } = state;
  const [stale, setStale] = useState<string | null>(null);
  const crew = reviewableSeats(seats);
  const review = reviews[selected.agent] ?? null;
  const card = cardOf(cards, selected);
  const next = nextPending(crew, reviews, selected.agent);
  const decide: Decide = async (hunk, decision, text) => {
    if (!review) return;
    setStale(null);
    try {
      const input: ReviewDecisionInput = { project, seat: selected.agent, tip: review.tip, id: hunk.id, decision };
      if (decision !== "approve") input.card = card?.id;
      if (decision === "reject") input.note = text;
      if (decision === "ask") input.question = text;
      setReview(await client.reviewDecision(input));
    } catch (e) {
      // Rule 2: the seat committed since this review was read. Show the current diff, not an error wall.
      if (e instanceof Error && / → 409/.test(e.message)) {
        const current = await client.review(project, selected.agent);
        if (current) setReview(current);
        setStale("The seat committed since you opened this review. It now shows the current changes.");
        return;
      }
      throw e;
    }
  };
  return (
    <div data-mixed-review className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 border-b border-[var(--v2-edge)] px-3 py-1.5 text-v2-small">
        {crew.map(s => {
          const r = reviews[s.agent];
          const why = seatErrors[s.agent];
          return (
            <button key={s.key} type="button" aria-pressed={s.key === selected.key} onClick={() => onFocus(s)} title={why}
              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--v2-edge-2)] px-2 py-0.5 text-[var(--v2-text-2)] aria-pressed:border-[var(--v2-accent)] aria-pressed:text-[var(--v2-text)]">
              {why && <span className="text-[var(--v2-warn)]">!</span>}
              {s.label}
              {r && <span className="text-[var(--v2-muted)]">{r.pendingCount ? `${r.pendingCount} pending` : "approved"}</span>}
            </button>
          );
        })}
        <span className="flex-1" />
        <Button variant="quiet" className="!px-2 !py-0.5 !text-v2-small" disabledReason={loading ? "Publishing the seats' diffs" : null} onClick={() => { void refresh(); }}>Refresh</Button>
        <Button variant="ghost" className="!px-2 !py-0.5 !text-v2-small" disabledReason={next ? null : "No seat has hunks waiting on you"} onClick={() => next && onFocus(next)}>Next pending ›</Button>
      </div>
      <div className="v2-mono flex min-w-0 items-center gap-2 border-b border-[var(--v2-edge)] px-3 py-1 text-v2-small text-[var(--v2-muted)]">
        <span className="min-w-0 flex-1 truncate">seat/{selected.agent}{review ? ` · ${review.tip.slice(0, 8)}` : ""}</span>
        <span>read-only review</span>
      </div>
      {error && <div role="alert" className="px-3 py-1.5 text-v2-body text-[var(--v2-bad)]">{error}</div>}
      {seatErrors[selected.agent] && <div role="alert" className="px-3 py-1.5 text-v2-body text-[var(--v2-bad)]">{seatErrors[selected.agent]}</div>}
      {stale && <div role="status" className="px-3 py-1.5 text-v2-body text-[var(--v2-warn)]">{stale}</div>}
      <div className="min-h-0 flex-1 overflow-auto">
        {!review && <div className="m-5 text-v2-base text-[var(--v2-muted)]">{
          !crew.includes(selected) ? `${selected.label} has no seat branch to review. Pick a crew seat above, or Next pending.`
            : loading ? "Publishing the seats' changes" : `${selected.label} has no committed changes to review.`}</div>}
        {review?.hunks.map(h => <HunkReview key={h.id} hunk={h} lost={lost[selected.agent]?.has(h.id) ?? false} card={card} onDecide={decide} />)}
      </div>
      {review && <div data-review-footer className="border-t border-[var(--v2-edge)] px-3 py-1.5 text-v2-small text-[var(--v2-muted)]">{footer(review)}</div>}
    </div>
  );
}
