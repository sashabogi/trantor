// The last lease row each project was seen with, so code that can't wait for the store can ask who leads.
// Every read and every write through this hub refreshes it. Writes are still fenced by the store's own lock.
function older(row, known) {
  return !!known && (row.generation - known.generation || row.renewedAt - known.renewedAt || known.expiresAt - row.expiresAt) < 0;
}

export function rememberRows(store) {
  const rows = new Map();
  // A read that started before a write can come back after it.
  const keep = (project, row) => {
    if (row && !older(row, rows.get(project))) rows.set(project, row);
    return row;
  };
  return {
    known: project => rows.get(project),
    async read(project) { return keep(project, await store.read(project)); },
    async locked(project, run) {
      let latest;
      const result = await store.locked(project, (row, save) => {
        latest = row;
        return run(row, async next => { await save(next); latest = next; });
      });
      keep(project, latest);
      return result;
    },
  };
}
