// The request ids the hub remembers (hub/request-ids.mjs), one row each: a save adds the new ones only.
// The hub never changes a row or the list in place, so the same object means the same content.
import { upsertRows } from "./pg-connection.mjs";

const clean = value => String(value || "").replaceAll("\0", "");
const missingFrom = (rows, other) => { const known = new Set(other); return rows.filter(row => !known.has(row)); };

export function changedSendIds(prev = [], next = []) {
  return prev === next ? { added: [], gone: [] } : { added: missingFrom(next, prev), gone: missingFrom(prev, next) };
}

export async function saveSendIds(client, orgId, { added, gone }) {
  if (gone.length) {
    await client.query("DELETE FROM send_ids WHERE org_id=$1 AND (from_session,key) IN (SELECT * FROM unnest($2::text[],$3::text[]))",
      [orgId, gone.map(row => clean(row.from)), gone.map(row => clean(row.key))]);
  }
  await upsertRows(client,
    `INSERT INTO send_ids(org_id, from_session, key, sum, message_id, ts) VALUES($1,$2,$3,$4,$5,$6)
     ON CONFLICT(org_id, from_session, key) DO UPDATE SET sum=EXCLUDED.sum, message_id=EXCLUDED.message_id, ts=EXCLUDED.ts`,
    added.map(row => [orgId, clean(row.from), clean(row.key), row.sum || "", Number(row.id), Number(row.ts)]),
    row => JSON.stringify([row[1], row[2]]));
}

export const sendIdFromRow = row => ({ from: row.from_session, key: row.key, sum: row.sum, id: Number(row.message_id), ts: Number(row.ts) });
