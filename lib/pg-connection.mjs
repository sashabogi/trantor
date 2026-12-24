// What keeps the hub alive and honest when its database connections break or stop answering.

export const ANSWER_MS = 15_000;

/// Without these listeners a cut connection is an uncaught error, and the hub exits.
export function hearErrors(pool, log = line => process.stderr.write(line)) {
  let last = 0;
  const heard = error => {
    if (Date.now() - last < 10_000) return;
    last = Date.now();
    log(`[trantor] database connection lost, a new one is opened: ${error.message}\n`);
  };
  pool.on("error", heard);
  pool.on("connect", client => client.on("error", heard));
  return pool;
}

/// A client whose every statement must be answered in time. One that was not is closed, never given back.
export function patient(client, ms = ANSWER_MS) {
  let broken = null;
  return {
    async query(...args) {
      if (broken) throw broken;
      let timer;
      const late = new Promise((_, reject) => {
        timer = setTimeout(() => {
          broken = new Error(`the database has not answered for ${Math.round(ms / 1000)} s`);
          reject(broken);
        }, ms);
      });
      try { return await Promise.race([client.query(...args), late]); }
      finally { clearTimeout(timer); }
    },
    async rollback() {
      try { await this.query("ROLLBACK"); } catch (error) { broken ||= error; }
    },
    release() { client.release(broken || undefined); },
  };
}

/// One statement on a connection of its own, for reads that may take longer but not for ever.
export async function askOnce(pool, ms, sql, values) {
  const client = patient(await pool.connect(), ms);
  try { return await client.query(sql, values); }
  finally { client.release(); }
}

const ROWS_PER_STATEMENT = 500;

/// The one-row upsert `sql` for many rows, so messages that wait together need one trip, not one each.
/// `key` names a row: Postgres refuses to touch the same one twice in a statement, so the last one counts.
export async function upsertRows(client, sql, rows, key) {
  const unique = [...new Map(rows.map(row => [key(row), row])).values()];
  const [, before, one, after] = /^([\s\S]*?VALUES)(\([^()]*\))([\s\S]*)$/.exec(sql);
  const results = [];
  for (let at = 0; at < unique.length; at += ROWS_PER_STATEMENT) {
    const part = unique.slice(at, at + ROWS_PER_STATEMENT);
    const width = part[0].length;
    const values = part.map((_, n) => one.replace(/\$(\d+)/g, (_match, d) => `$${Number(d) + n * width}`));
    results.push({ rows: part, result: await client.query(before + values.join(",") + after, part.flat()) });
  }
  return results;
}

/// Calls connect until it holds, and again whenever the connection it returned is lost.
export function keepConnected(connect, { closed, retryMs = 2000, log = line => process.stderr.write(line) }) {
  let timer = null, told = false;
  const again = () => {
    if (closed() || timer) return;
    timer = setTimeout(() => { timer = null; void attempt(); }, retryMs);
    timer.unref?.();
  };
  const attempt = async (first = false) => {
    try { await connect(again, first); told = false; }
    catch (error) {
      if (!told) log(`[trantor] no connection for changes by others (${error.message}), trying again\n`);
      told = true;
      again();
    }
  };
  return attempt(true);
}
