#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { removalPlan, removeSetup } from '../lib/remove-setup.mjs';
import { assertNoSessions } from '../lib/uninstall-sessions.mjs';
import { homedir } from 'node:os';
try {
assertNoSessions({ home: homedir() });
const purgeData = process.argv.includes('--purge-data');
console.log(removalPlan({ purgeData }).map(line => `• ${line}`).join('\n'));
if (!process.argv.includes('--yes')) {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  let answer;
  try { answer = await prompt.question(purgeData ? 'Remove Trantor AND permanently delete personal data? [y/N] ' : 'Remove these Trantor additions? [y/N] '); }
  finally { prompt.close(); }
  if (!/^y(es)?$/i.test(answer.trim())) { console.log('Nothing removed.'); process.exit(0); }
}
const failures = await removeSetup({ purgeData });
for (const failure of failures) console.error(failure);
console.log(failures.length ? 'Removal needs the follow-up steps above.' : 'Trantor setup additions removed.');
process.exitCode = failures.length ? 1 : 0;

} catch (error) { console.error(error.message); process.exitCode = 1; }
