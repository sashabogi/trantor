import { wakeOnce, wakeHubApi } from '../../bin/wake-nudge.mjs';
import { load } from '../../lib/identity.mjs';
const [hub, socketPath, pollStamp] = process.argv.slice(2);
const api = wakeHubApi({ hub, identity: load('wake:studio-mac') });
await wakeOnce({ api, bus: process.env.AGENT_BUS_DIR, verifyMs: 500,
  resolver: async () => ({ socketPath, pollStamp, token: 'fixture-token', sid: 'idle-fixture' }), log: () => {} });
