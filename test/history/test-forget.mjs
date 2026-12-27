import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openHistory } from '../../lib/history/index.mjs';
import { FORMAT } from '../../lib/history/storage.mjs';
import { at, json, lines, stores } from './fixtures.mjs';

const root = fileURLToPath(new URL('../../.agent-bus-out/', import.meta.url));
mkdirSync(root, { recursive: true });
for (const backend of [undefined, 'scan']) {
  for (const enabled of [true, false]) {
    test(`forget all preserves prior deletions with history ${enabled ? 'on' : 'off'} (${backend || 'sqlite'})`, async () => {
      const home = mkdtempSync(join(root, 'history-forget-'));
      const env = { ...process.env, HOME: home, AGENT_BUS_DIR: join(home, '.agent-bus'), TRANTOR_DEV_ROOT: join(home, 'development') };
      const config = join(env.AGENT_BUS_DIR, 'config.json');
      const open = () => openHistory('harbor', { env, backend });
      const { claude, cwd } = stores(home, 'harbor');
      const row = (sessionId, content) => ({ type: 'user', sessionId, cwd, timestamp: at, message: { role: 'user', content } });
      let history = open();
      try {
        await history.update();
        assert.equal(history.list().total, 4);
        assert.deepEqual(await history.forget('claude:claude'), { forgotten: 1 });
        history.close();

        json(config, { history: { enabled } });
        history = open();
        assert.equal(history.enabled, enabled);
        assert.deepEqual(await history.forget(), { forgotten: 3 });
        if (!enabled) assert.deepEqual(await history.forget(), { forgotten: 0 });
        history.close();

        appendFileSync(claude, JSON.stringify(row('claude', 'Late addition')) + '\n');
        json(config, { history: { enabled: true } });
        history = open();
        history.store.write({ entries: [['meta', 'format', FORMAT - 1]] });
        await history.update({ catalogOnly: true });
        assert.equal(history.store.get('meta', 'format'), FORMAT);
        assert.equal(history.list().total, 0);
        lines(join(dirname(claude), 'new.jsonl'), [row('new', 'Another conversation')]);
        await history.update();
        assert.deepEqual(history.list().chats.map(chat => chat.chat), ['claude:new']);
        assert.equal(history.show({ chat: 'claude:claude' }).total, 0);
        assert.equal(history.search({ query: 'late addition' }).total, 0);
        assert.equal(history.search({ query: 'blue bridge' }).total, 0);
        assert.equal(history.search({ query: 'another conversation' }).total, 1);
      } finally {
        history.close();
        rmSync(home, { recursive: true, force: true });
      }
    });
  }
}
