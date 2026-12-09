import { useId, useRef, useState } from "react";
import { Button } from "./Button";

export const DECISION_COPY = {
  proposal: { decline: "Deny", affirm: "Approve", consequence: "Approve grants the requested scope under its conditions and exclusions. Deny leaves it unapproved." },
  hold: { decline: "No-go", affirm: "Go", consequence: "Go permits the edit. No-go keeps it held until the earlier claim ends." },
} as const;

export type DecisionActionsProps = {
  kind: keyof typeof DECISION_COPY;
  onOpen: () => void;
  onDecline: () => void | Promise<void>;
  onAffirm: () => void | Promise<void>;
  busy?: boolean;
  disabledReason?: string | null;
};

/** Callbacks retain their feature's policy; only the order, emphasis and consequence copy are shared. */
export function DecisionActions({ kind, onOpen, onDecline, onAffirm, busy = false, disabledReason }: DecisionActionsProps) {
  const copy = DECISION_COPY[kind];
  const description = useId();
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);
  const run = async (action: () => void | Promise<void>) => {
    if (inFlight.current || busy || disabledReason) return;
    inFlight.current = true;
    setPending(true);
    try { await action(); }
    finally { inFlight.current = false; setPending(false); }
  };
  return <div className="flex min-w-0 flex-col gap-1.5" data-decision-actions={kind}>
    <p id={description} className="m-0 text-v2-small text-[var(--v2-muted)]">{copy.consequence}</p>
    <div className="flex flex-wrap items-center justify-end gap-2" aria-describedby={description}>
      <Button variant="quiet" size="sm" onClick={onOpen}>Open</Button>
      <Button variant="secondary" size="sm" busy={busy || pending} disabledReason={disabledReason} onClick={() => void run(onDecline)}>{copy.decline}</Button>
      <Button variant="primary" size="sm" busy={busy || pending} disabledReason={disabledReason} onClick={() => void run(onAffirm)}>{copy.affirm}</Button>
    </div>
  </div>;
}
