// Quiet is not dead: the item stays running. Only the hub decides it, so every screen says the same.
const QUIET_MINUTES = 20;
/** When the last news came, if that is too long ago. An item may name a longer time, never a shorter one. */
export function quietSince(row, now) {
  const minutes = Math.max(QUIET_MINUTES, row.quietAfter ?? 0);
  return row.state === 'running' && now - row.updatedAt >= minutes * 60e3 ? row.updatedAt : null;
}
/** Silence sends no event of its own, so screens hear once that an item went quiet. Its revision stays: nothing new to look at. */
export function tellQuiet({ told, emit, now }, row) {
  if (quietSince(row, now()) === null || told.get(row) === row.rev) return;
  told.set(row, row.rev);
  emit({ type: 'live.updated', project: row.project, id: row.id, rev: row.rev, state: row.state });
}
