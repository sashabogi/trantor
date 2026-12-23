// #17754: a lost worker reply must not become the next writer's identity or completion.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import threads from 'node:worker_threads';
import {syncBuiltinESMExports} from 'node:module';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {started, PROJECT} from './_world.mjs';
import {gitProcess} from '../../lib/carry/process.mjs';
import {writeJournal} from '../../lib/carry/journal.mjs';
import {writeState} from '../../lib/carry/store.mjs';

test('a timed out bridge is discarded before another writer can start', () => {
  const {laptop: a} = started();
  const j = {file: a.at('.git/carry-timeout.json'), project: PROJECT, gitDir: a.at('.git'), inode: 'fixture', incoming: {workCommit: 'x'}};
  mkdirSync(join(a.bus, 'carry'), {recursive: true});
  writeJournal(j); writeState(a.env, PROJECT, {journal: j});
  const receive = threads.receiveMessageOnPort, command = ['-e', 'process.stdout.write("completed")'];
  const options = {env: a.env, journal: j.file, timeout: 200, maxBuffer: 1024};
  // Leave both the PID and completion queued, as if the parent never received the worker's reply.
  threads.receiveMessageOnPort = () => undefined; syncBuiltinESMExports();
  try {
    assert.throws(() => gitProcess.spawnSync(process.execPath, command, options), error => error.writerUncertain === true);
  } finally { threads.receiveMessageOnPort = receive; syncBuiltinESMExports(); }
  const result = gitProcess.spawnSync(process.execPath, command, {...options, timeout: 10000});
  assert.equal(result.status, 0, String(result.stderr));
  assert.equal(String(result.stdout), 'completed');
});
