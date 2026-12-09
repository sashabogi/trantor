import assert from 'node:assert/strict';
import pg from 'pg';
import { pgTest, postgresConnection } from './pg-fixture.mjs';

pgTest('automatic PostgreSQL uses a short private socket and disables TCP listeners', async t => {
  const connection = await postgresConnection();
  const client = new pg.Client(connection);
  t.after(() => client.end());
  await client.connect();
  assert.equal((await client.query('SELECT 1 AS ready')).rows[0].ready, 1);
  if (process.env.DISPATCHER_TEST_DATABASE_URL || process.env.RELAY_TEST_PG_URL) return;
  assert.equal((await client.query('SHOW listen_addresses')).rows[0].listen_addresses, '');
  const socket = (await client.query('SHOW unix_socket_directories')).rows[0].unix_socket_directories;
  assert.match(socket, /^\/tmp\/trantor-pg-/);
  assert.ok(Buffer.byteLength(`${socket}/.s.PGSQL.${connection.port}`) < 103);
});
