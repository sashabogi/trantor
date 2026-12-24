import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createNotifier } from '../../hub/notifier.mjs';
import { createAuthRuntime } from '../../hub/auth.mjs';
import { routeNotifications, notificationReference } from '../../hub/routes/notifications.mjs';
import { createSessionRuntime } from '../../hub/routes/session.mjs';
import { PgStore } from '../../lib/store-pg.mjs';
import { generate, signRequest } from '../../lib/identity.mjs';
import { startTestHub, freePort } from '../lib/test-hub.mjs';

let pass = 0, fail = 0;
function check(name, condition) {
  if (condition) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}`); }
}
const owner = generate(), other = generate();
const identity = key => ({ pubkey: key.pubkey, name: key === owner ? 'operator' : 'other', kind: 'human', scopes: [{ project: 'proj', role: 'owner' }] });
const state = { identities: { [owner.pubkey]: identity(owner), [other.pubkey]: identity(other) },
  aliases: {}, peers: { seat: { kind: 'agent' } },
  devices: [{ pubkey: owner.pubkey, apns_token: 'a'.repeat(64), env: 'sandbox', preview_mode: 'project' }],
  verifyGates: [{ id: 2, project: 'proj', status: 'open' }], proposals: [{ id: 3, project: 'proj' }],
  messages: [{ id: 5, project: 'proj', to: 'operator' }], events: [{ id: 6, project: 'proj', type: 'presence.offline' }] };
let dirty = 0;
const markDirty = () => { dirty++; };
const authRuntime = createAuthRuntime({state, markDirty, AUTH_MODE:'enforce', LOOPBACK_BIND:true});
const {privateKey} = generateKeyPairSync('ec', {namedCurve:'prime256v1'});
const env = { APNS_KEY_ID:'test', APNS_TEAM_ID:'test', APNS_PRIVATE_KEY:privateKey.export({type:'pkcs8',format:'pem'}) };
let requests = [], logs = [], response = {status:200};
const notifier = createNotifier({ state, markDirty, canRead:authRuntime.canRead, env,
  transport:async request => {requests.push(request); if(response instanceof Error) throw response; return response;}, log:line => logs.push(line) });
const events = [
  {type:'hold.opened', holdId:1, file:'CONTENT_CANARY', reason:'CONTENT_CANARY'},
  {type:'verify.gate.opened', gateId:2, claim:'CONTENT_CANARY'},
  {type:'proposal.filed', proposalId:3, scope:'CONTENT_CANARY'},
  {type:'ask.opened', toolId:'tool', question:'CONTENT_CANARY'},
  {type:'message', msgId:5, toSession:'operator', text:'CONTENT_CANARY'},
  {type:'presence.offline', id:6},
].map(event => ({project:'proj', by:'seat', ...event}));
for(const mode of ['project','private']) {
  state.devices[0].preview_mode = mode;
  for(const event of events) {
    requests = [];
    await notifier.notify(event);
    const request = requests[0], body = JSON.parse(request.body);
    check(`${mode} ${event.type} uses safe preview`, !request.body.includes('CONTENT_CANARY') && !request.body.includes('seat"') && body.aps.alert.body === (mode === 'private' ? 'Open Trantor' : 'proj'));
    check(`${mode} ${event.type} preserves legacy action routing`, body.v === 2 && Number.isInteger(body.id) && ['hold','gate','proposal','ask','message','presence'].includes(body.kind));
    check(`${mode} ${event.type} route reference is present`, /^[\w-]{32}$/.test(body.ref));
    check(`${mode} ${event.type} restricts project/tool metadata`, mode === 'private' ? !('project' in body) && !('toolId' in body) && !request.headers['apns-collapse-id'].includes('tool') : body.project === 'proj');
  }
}
const ctx = {state, markDirty, canRead:authRuntime.canRead, overseer:{listHolds:()=>[{id:1,project:'proj'}]}, findNotificationAsk:()=>({project:'proj',session:'chat'}), json:(_res,status,body)=>({status,body})};
const auth = {pubkey:owner.pubkey,identity:state.identities[owner.pubkey]};
const gateRef = state.notificationRefs.find(row => row.kind === 'gate').ref;
async function route(ref, signer=auth) { return routeNotifications({req:{method:'GET'},P:'/notification/resolve',q:{ref},auth:signer,ctx}); }
for(const row of state.notificationRefs) check(`resolves ${row.kind} after authentication`, (await route(row.ref)).status === 200);
check('unsigned detail denied', (await route(gateRef,{})).status === 401);
check('foreign recipient denied', (await route(gateRef,{pubkey:other.pubkey,identity:state.identities[other.pubkey]})).status === 404);
state.identities[owner.pubkey].scopes = [{project:'elsewhere',role:'owner'}];
check('scope loss denies old reference', (await route(gateRef)).status === 404);
state.identities[owner.pubkey].scopes = [{project:'proj',role:'owner'}];
state.identities[owner.pubkey].revoked = true;
check('revocation denies old reference', (await route(gateRef)).status === 401);
delete state.identities[owner.pubkey].revoked;
state.verifyGates[0].status='verified';
check('resolved target still routes to authoritative detail', (await route(gateRef)).status===200);
requests=[];
await notifier.notify({type:'verify.gate.resolved',project:'proj',gateId:2});
const cleared=JSON.parse(requests[0].body);
check('silent clear preserves reference and action IDs', cleared.ref===gateRef && cleared.kind==='gate' && cleared.id===2 && cleared.aps['content-available']===1 && !cleared.aps.alert);
const refCount=state.notificationRefs.length;
await notifier.notify(events[1]);
check('duplicate delivery reuses reference', state.notificationRefs.length===refCount);
response = new Error(state.devices[0].apns_token + gateRef);
await notifier.notify(events[1]);
response={status:500,body:JSON.stringify({reason:state.devices[0].apns_token+gateRef})};
await notifier.notify(events[1]);
check('transport errors never log tokens or references', logs.length===2 && logs.every(line=>!line.includes(gateRef)&&!line.includes(state.devices[0].apns_token)));

const sessionRuntime=createSessionRuntime({state:{sessionPrompts:[]},markDirty(){},appendEvent(){},pushEventToStreams(){}});
const sessionCtx={body:async req=>req.testBody,json:(_res,status,body)=>({status,body}),canon:x=>x,scopeAllows:()=>true};
await sessionRuntime.route({req:{method:'POST',testBody:{project:'proj',session:'chat-one',turns:[{idx:0,blocks:[{kind:'ask',toolId:'tool'}]}]}},P:'/session/chat',q:{},auth,ctx:sessionCtx});
check('read-only ask lookup finds exact current session',sessionRuntime.findNotificationAsk('proj','tool')?.session==='chat-one');
await sessionRuntime.route({req:{method:'POST',testBody:{project:'proj',session:'chat-two',turns:[]}},P:'/session/chat',q:{},auth,ctx:sessionCtx});
check('read-only ask lookup expires on mirror replacement',sessionRuntime.findNotificationAsk('proj','tool')===null);

const queries=[];
const client={query:async(sql,values)=>{queries.push({sql:String(sql),values});return {rows:[]};},release(){},on(){return this;},once(){return this;}};
const pg=new PgStore({pool:{query:client.query,connect:async()=>client}});
await pg.saveDelta('local',{devices:[],notificationRefs:[]},state,{src:'test'});
check('PG delta writes privacy mode', queries.some(q=>q.sql.includes('INSERT INTO devices')&&q.values[9]==='private'));
check('PG delta writes reference collection', queries.some(q=>q.sql.includes('INSERT INTO kv')&&q.values.includes('notificationRefs')));
queries.length=0;
await pg.saveSnapshot('local',state);
check('PG snapshot writes privacy mode and references', queries.some(q=>q.sql.includes('INSERT INTO devices')&&q.values[9]==='private') && queries.some(q=>q.sql.includes('INSERT INTO kv')&&q.values.includes('notificationRefs')));
const readClient={query:async sql=>({rows:String(sql).includes('MAX(id)')?[{max_id:6}]:String(sql).includes('FROM devices')?[{...state.devices[0],created:1}]:String(sql).includes('FROM kv')?[{key:'notificationRefs',value:state.notificationRefs}]:[]})};
const restored=await new PgStore({pool:{connect:async()=>({...readClient,release(){}})}}).loadSnapshot('local');
check('PG load restores privacy and routing', restored.devices[0].preview_mode==='private' && restored.notificationRefs.some(row=>row.ref===gateRef));

const out=resolve('.agent-bus-out'); mkdirSync(out,{recursive:true});
const dir=mkdtempSync(join(out,'privacy-'));
async function signed(base,key,method,path,value) {
  const body=value===undefined?undefined:JSON.stringify(value);
  const headers=signRequest(key,{method,path,body});
  const r=await fetch(base+path,{method,headers:{...headers,'content-type':'application/json'},body});
  return {status:r.status,body:await r.json()};
}
try {
  for(const mode of ['enforce','warn','off']) {
    writeFileSync(join(dir,'bus.json'),JSON.stringify(state));
    const publicPort=await freePort();
    const hub=await startTestHub({ticks:true,dir,env:{RELAY_AUTH:mode,RELAY_PERSIST_RETRY_BASE_MS:'20',RELAY_PUBLIC_PORT:String(publicPort),RELAY_HOST:'127.0.0.1',APNS_KEY_ID:'',APNS_PRIVATE_KEY:''}});
    try {
      const path='/notification/resolve?ref='+gateRef;
      check(`${mode}: unsigned resolve denied`, (await fetch(hub.base+path)).status===401);
      check(`${mode}: unsigned public resolve denied`, (await fetch(`http://127.0.0.1:${publicPort}`+path)).status===401);
      check(`${mode}: signed public resolve works`, (await signed(`http://127.0.0.1:${publicPort}`,owner,'GET',path)).status===200);
      check(`${mode}: signed resolve works after JSON restart`, (await signed(hub.base,owner,'GET',path)).status===200);
      check(`${mode}: invalid signature denied`, (await fetch(hub.base+path,{headers:{'x-trantor-pubkey':owner.pubkey}})).status===401);
      if(mode==='enforce') {
        const askRef=state.notificationRefs.find(row=>row.kind==='ask').ref;
        const askPath='/notification/resolve?ref='+askRef;
        check('ask missing after restart is unavailable', (await signed(hub.base,owner,'GET',askPath)).status===404);

        let r=await signed(hub.base,owner,'POST','/device/register',{apnsToken:state.devices[0].apns_token});
        check('registration omission preserves private mode',r.status===200&&r.body.device.preview_mode==='private');
        r=await signed(hub.base,owner,'POST','/device/register',{apnsToken:'c'.repeat(64)});
        check('token rotation preserves private mode',r.status===200&&r.body.device.preview_mode==='private');
        r=await signed(hub.base,owner,'POST','/device/register',{apnsToken:state.devices[0].apns_token,previewMode:'full'});
        check('full preview rejected',r.status===400);
        r=await signed(hub.base,owner,'POST','/device/register',{apnsToken:state.devices[0].apns_token,previewMode:'project'});
        check('project preview can be selected',r.status===200&&r.body.device.preview_mode==='project');
        r=await signed(hub.base,other,'POST','/device/register',{apnsToken:'b'.repeat(64)});
        check('legacy registration defaults to project',r.status===200&&r.body.device.preview_mode==='project');
        await hub.tick("persist");
        const disk=JSON.parse(readFileSync(join(dir,'bus.json'),'utf8'));
        check('JSON persists reference and updated preview mode',disk.notificationRefs.some(row=>row.ref===gateRef)&&disk.devices.find(d=>d.pubkey===owner.pubkey).preview_mode==='project');
      }
      check(`${mode}: logs omit routing reference`,!hub.stderr.includes(gateRef));
    } finally {await hub.stop();}
  }
} finally {rmSync(dir,{recursive:true,force:true});}
state.verifyGates=[];
check('pruned target returns unavailable and removes reference', (await route(gateRef)).status===404&&!state.notificationRefs.some(row=>row.ref===gateRef));
check('unknown reference unavailable', (await route('missing')).status===404);
check('reference creation marked durable state dirty',dirty>0);
console.log(`${fail?'FAIL':'PASS'} — ${pass} passed, ${fail} failed`);
process.exitCode=fail?1:0;
