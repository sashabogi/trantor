import { useCallback, useEffect, useRef, useState } from "react";
import type { LiveApi } from "./api";
import type { LiveItem } from "./model";

/** The open thing with its versions. The row the list already has stands in until the hub answers. */
export function useLiveThing(api: LiveApi, project: string, id: string | undefined, row: LiveItem | undefined, wanted: boolean, visible: boolean) {
  const [held, setHeld] = useState<{ id: string; item: LiveItem | null } | null>(null);
  const [failed, setFailed] = useState(false);
  const [turn, setTurn] = useState(0);
  const rev = row?.rev, answered = useRef<{ api: LiveApi; key: string } | null>(null);
  useEffect(() => {
    if (!id || !wanted) { answered.current = null; return; }
    const key = JSON.stringify([project, id, rev, turn]), last = answered.current;
    // Coming back into sight is no reason to read again; an answer that is still missing is.
    if (!visible || last?.api === api && last.key === key) return;
    let alive = true;
    void api.item(project, id).then(item => { if (alive) { answered.current = { api, key }; setHeld({ id, item }); setFailed(false); } }).catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [api, project, id, wanted, rev, turn, visible]);
  const again = useCallback(() => setTurn(v => v + 1), []);
  const known = held && held.id === id ? held.item : undefined;
  if (!known) return { item: row, gone: known === null && !row, failed, again };
  if (!row || row.rev <= known.rev) return { item: { ...known, seen: row?.seen ?? known.seen, inApp: row?.inApp === undefined ? known.inApp : row.inApp }, gone: false, failed, again };
  // Newer news than the last full answer.
  return { item: row, gone: false, failed, again };
}
