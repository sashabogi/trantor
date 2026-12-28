import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { needsYouItem } from '../../hub/needs-you.mjs';
import { createLiveActivities } from '../../hub/live-activities.mjs';
import { createNotifier } from '../../hub/notifier.mjs';
import { createAuthRuntime } from '../../hub/auth.mjs';
import { createEventRuntime } from '../../hub/events.mjs';
import { routeLiveActivities } from '../../hub/routes/live-activities.mjs';
import { createSessionRuntime } from '../../hub/routes/session.mjs';
import { routeAdmin } from '../../hub/routes/admin.mjs';
import { routeNotifications } from '../../hub/routes/notifications.mjs';
import { PgStore } from '../../lib/store-pg.mjs';
import { generate, signRequest } from '../../lib/identity.mjs';
import { startTestHub, freePort } from '../lib/test-hub.mjs';
import { eventually } from '../lib/waits.mjs';

let pass=0, fail=0;
function check(name,value) { if(value) {pass++;console.log(`  ✓ ${name}`);} else {fail++;console.log(`  ✗ ${name}`);} }
const owner=generate(), other=generate();
let time=1800000000000, dirty=0, requests=[], result={status:200}, waiting=[];
const device={pubkey:owner.pubkey,apns_token:'a'.repeat(64),env:'sandbox',bundle_id:'ai.trantor.companion',preview_mode:'project',muted_projects:[]};
const state={identities:{[owner.pubkey]:{pubkey:owner.pubkey,name:'operator',scopes:[{project:'proj',role:'owner'}]},[other.pubkey]:{pubkey:other.pubkey,name:'other',scopes:[{project:'proj',role:'owner'}]}},devices:[device],peers:{},verifyGates:[],proposals:[],events:[],aliases:{}};
const markDirty=()=>{dirty++;};
const authRuntime=createAuthRuntime({state,markDirty,AUTH_MODE:'enforce',LOOPBACK_BIND:true});
const {privateKey}=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
const env={APNS_KEY_ID:'test',APNS_TEAM_ID:'test',APNS_PRIVATE_KEY:privateKey.export({type:'pkcs8',format:'pem'})};
const logs=[];
let responder=async()=>result;
const notifier=createNotifier({state,markDirty,canRead:authRuntime.canRead,now:()=>time,env,log:line=>logs.push(line),transport:async request=>{requests.push(request);return responder(request);}});
const runtime=createLiveActivities({state,markDirty,canRead:authRuntime.canRead,notifier,
  needsYou:()=>({count:waiting.length,first:waiting[0]||null}),now:()=>time});
// Lifecycle checks run in separate delivery windows; burst timing is exercised in test-live-activities-needs-you.
const live={...runtime,
  refresh:()=>{time+=10000;return runtime.refresh();},
  notify:event=>{time+=10000;return runtime.notify(event);},
  peerChanged:session=>{time+=10000;return runtime.peerChanged(session);}};
notifier.observeActivities(live.notify);
const eventRuntime=createEventRuntime({state,markDirty,AUTH_MODE:'enforce',ONLINE_MS:1000,canon:x=>x,notifier});
const ctx={...authRuntime,...eventRuntime,state,markDirty,AUTH_MODE:'enforce',liveActivities:live,body:async req=>req.data,json:(_res,status,body)=>({status,body}),now:()=>time,PEER_TTL_MS:999999999999,overseer:{}};
const auth={pubkey:owner.pubkey,identity:state.identities[owner.pubkey]};
const token1='b'.repeat(64), token2='c'.repeat(64), token3='d'.repeat(64);
async function route(data,path='register',signer=auth) {return routeLiveActivities({req:{method:'POST',data},P:'/device/live-activity/'+path,auth:signer,ctx});}
const register=(token=token1,id='activity-one')=>{time+=10000;return route({activityId:id,pushToken:token,schemaVersion:1});};
const payload=()=>JSON.parse(requests.at(-1).body).aps;
check('unsigned registration denied',(await route({},'register',{})).status===401);
check('null body refused',(await route(null)).status===400);
check('malformed token refused',(await route({activityId:'x',pushToken:'invalid',schemaVersion:1})).status===400);
check('nonstring identifier refused',(await route({activityId:123,pushToken:token1,schemaVersion:1})).status===400);
check('client fleet state refused',(await route({activityId:'x',pushToken:token1,schemaVersion:1,state:'working'})).status===400);
check('schema version enforced',(await route({activityId:'x',pushToken:token1,schemaVersion:9})).status===400);
check('unregistered signer cannot register',(await route({activityId:'x',pushToken:token1,schemaVersion:1},'register',{pubkey:other.pubkey,identity:state.identities[other.pubkey]})).status===409);
check('register succeeds',(await register()).status===200);
check('initial snapshot says unavailable, not zero',payload()['content-state'].state==='unavailable'&&payload()['content-state'].workingCount===null);
const first=requests[0];
check('APNs activity headers and sandbox host',first.headers['apns-push-type']==='liveactivity'&&first.headers['apns-topic']==='ai.trantor.companion.push-type.liveactivity'&&first.headers['apns-priority']==='5'&&first.host==='api.sandbox.push.apple.com');
check('activity update has no duplicate alert',!payload().alert&&!payload().sound&&payload().event==='update');
const heartbeat={session:'codex:proj',project:'proj',kind:'agent',phase:'working',phaseSince:time-10000,status:'SECRET_STATUS',llm:'codex'};
async function beat(data=heartbeat) {return routeAdmin({req:{method:'POST',data},P:'/register',q:{},auth:{...auth,identity:{...auth.identity,name:data.session}},ctx});}
const beforeHuman=requests.length;
await beat({...heartbeat,session:'human:proj',kind:'human',phase:'idle'});
check('human presence cannot turn no fleet data into confirmed zero',requests.length===beforeHuman&&payload()['content-state'].state==='unavailable');
await beat();
check('phase is applied before snapshot',payload()['content-state'].state==='working'&&payload()['content-state'].workingCount===1);
check('system timer uses episode start',payload()['content-state'].startedAt===Math.floor(heartbeat.phaseSince/1000));
check('working seat uses safe metadata',payload()['content-state'].seat==='codex:proj'&&payload()['content-state'].vendor==='codex'&&!requests.at(-1).body.includes('SECRET_STATUS'));
const seatRef=payload()['content-state'].targetRef;
const seatRoute=signer=>routeNotifications({req:{method:'GET'},P:'/notification/resolve',q:{ref:seatRef},auth:signer,ctx});
const seatResolved=await seatRoute(auth);
check('activity reference resolves exact seat',seatResolved.status===200&&seatResolved.body.kind==='seat'&&seatResolved.body.session==='codex:proj');
check('foreign signer cannot resolve seat reference',(await seatRoute({pubkey:other.pubkey,identity:state.identities[other.pubkey]})).status===404);
check('unsigned seat reference denied',(await seatRoute({})).status===401);
const before=requests.length;
for(let i=0;i<10;i++) await beat();
check('10 identical heartbeats cause zero sends',requests.length===before);
await register();
check('identical registration is idempotent',requests.length===before&&state.liveActivities.length===1);
await beat({...heartbeat,session:'other:proj'});
check('additional working count excludes featured seat',payload()['content-state'].workingCount===2&&payload()['content-state'].additionalWorkingCount===1);
const hold=needsYouItem('hold',7,'proj','codex:proj',time,'PRIVATE_CLAIM','/hold/decide',{id:7},{id:7});
waiting=[hold];
await notifier.notify({type:'hold.opened',holdId:7,project:'proj',claim:'PRIVATE_CLAIM'});
const activityRequest=requests.findLast(r=>r.headers['apns-push-type']==='liveactivity');
check('needs-you takes priority without leaking claim',JSON.parse(activityRequest.body).aps['content-state'].state==='needs-you'&&!activityRequest.body.includes('PRIVATE_CLAIM'));
const target=JSON.parse(activityRequest.body).aps['content-state'].targetRef;
check('decision target resolves to exact hold',state.notificationRefs.some(row=>row.ref===target&&row.kind==='hold'&&row.id===7));
waiting=[];
await live.notify({type:'hold.decided'});
waiting=[needsYouItem('question','chat:tool-ask','proj','studio-mac',time,'Question?','/session/answer',{session:'chat',toolId:'tool-ask'},{})];
await live.notify({type:'ask.opened'});
check('ask episode raises needs-you',payload()['content-state'].state==='needs-you'&&state.notificationRefs.some(row=>row.kind==='ask'&&row.toolId==='tool-ask'));
waiting=[];await live.notify({type:'ask.answered'});
check('answer returns to working',payload()['content-state'].state==='working');
device.preview_mode='private';await live.refresh();
check('private payload omits identifying metadata',payload()['content-state'].project===null&&payload()['content-state'].seat===null&&payload()['content-state'].vendor===null&&!requests.at(-1).body.includes('codex:proj'));
await register(token2);
check('token rotation replaces one row',state.liveActivities.length===1&&state.liveActivities[0].pushToken===token2&&requests.at(-1).path.endsWith(token2));
await route({activityId:'activity-one',pushToken:token1},'unregister');
check('stale unregister preserves rotated token',state.liveActivities.length===1);
const n=requests.length;
await live.notify({type:'heartbeat'});
check('unrelated events do not send',requests.length===n);
await live.notify({type:'hub.reload'});
check('restart invalidates cached working freshness',payload()['content-state'].state==='unavailable');
await beat();await beat({...heartbeat,session:'other:proj'});
result={status:500};
waiting=[hold];await live.notify({type:'hold.opened'});
const failedFingerprint=state.liveActivities[0].fingerprint;
result={status:200};await live.notify({type:'ask.answered'});
check('failed snapshot retries latest state on next episode',state.liveActivities[0].fingerprint!==failedFingerprint&&payload()['content-state'].state==='needs-you');
waiting=[];await live.notify({type:'hold.decided'});
await beat({...heartbeat,phase:'idle'});await beat({...heartbeat,session:'other:proj',phase:'idle'});
check('confirmed idle sends final end content',payload().event==='end'&&payload()['content-state'].state==='ended'&&payload()['content-state'].workingCount===0);
const endCount=requests.length;await live.refresh();check('ended activity is not repeatedly ended',requests.length===endCount);
await register(token3,'activity-two');
check('new activity replaces prior row',state.liveActivities.length===1&&state.liveActivities[0].activityId==='activity-two');
await route({activityId:'activity-two',pushToken:token3},'unregister');
await route({activityId:'activity-two',pushToken:token3},'unregister');
check('matching unregister is idempotent',state.liveActivities.length===0);
await beat();await beat({...heartbeat,session:'other:proj'});await register();
result={status:410};device.preview_mode='project';await live.refresh();
check('410 removes activity only',state.liveActivities.length===0&&state.devices.length===1);
result={status:200};await register();
result={status:400,body:JSON.stringify({reason:'BadDeviceToken'})};device.preview_mode='private';await live.refresh();
check('BadDeviceToken removes only the activity registration',state.liveActivities.length===0&&state.devices.length===1);
result={status:200};await register();
let release;
responder=()=>new Promise(resolve=>{release=resolve;});
device.preview_mode='project';const pending=live.refresh();
await eventually(()=>release,'the replaced activity delivery to start');
const rotating=register(token2);
release({status:410});responder=async()=>({status:200});
await pending;await rotating;
check('late invalid-token response cannot delete rotation',state.liveActivities.length===1&&state.liveActivities[0].pushToken===token2);
state.identities[owner.pubkey].scopes=[{project:'other',role:'read'}];await live.notify({type:'identity.changed'});
check('scope loss removes visible project data',payload()['content-state'].project===null&&payload()['content-state'].targetRef===null);
state.identities[owner.pubkey].scopes=[{project:'proj',role:'owner'}];
await register(token3,'activity-three');state.identities[owner.pubkey].revoked=true;await live.refresh();
check('revocation removes activity row',state.liveActivities.length===0);delete state.identities[owner.pubkey].revoked;
await register();state.devices[0]={...device,apns_token:'e'.repeat(64)};await live.refresh();
check('device replacement removes bound activity',state.liveActivities.length===0);state.devices[0]=device;
check('logs contain no activity or device tokens',logs.every(line=>![token1,token2,token3,device.apns_token].some(value=>line.includes(value))));
check('activity timestamps use send time without inventing future seconds', [token1,token2,token3].every(token=>{const ts=requests.slice(0,endCount).filter(r=>r.headers['apns-push-type']==='liveactivity'&&r.path.endsWith(token)).map(r=>JSON.parse(r.body).aps.timestamp);return ts.every((value,index)=>value<=Math.floor(time/1000)&&(index===0||value>=ts[index-1]));}));
check('state changes mark persistence dirty',dirty>0);

let finishObserver, alertSent=false;
const independent=createNotifier({state,markDirty,canRead:authRuntime.canRead,env,log(){},transport:async()=>{alertSent=true;return {status:200};}});
independent.observeActivities(()=>new Promise(resolve=>{finishObserver=resolve;}));
const alert=independent.notify({type:'verify.gate.opened',gateId:9,project:'proj'});
await eventually(()=>alertSent,'the normal decision alert to send');
check('activity delivery cannot delay normal decision alert',alertSent);
finishObserver();await alert;

const disabled=createLiveActivities({state,markDirty,canRead:authRuntime.canRead,notifier:{configured:false}});
check('missing APNs configuration returns explicit conflict',(await routeLiveActivities({req:{method:'POST',data:{activityId:'x',pushToken:token1,schemaVersion:1}},P:'/device/live-activity/register',auth,ctx:{...ctx,liveActivities:disabled}})).status===409);
await register();
state.devices.push({...device,pubkey:other.pubkey,apns_token:'f'.repeat(64)});
check('foreign signer cannot take an activity token',(await route({activityId:'activity-one',pushToken:token1,schemaVersion:1},'register',{pubkey:other.pubkey,identity:state.identities[other.pubkey]})).status===409);
await route({activityId:'activity-one',pushToken:token1},'unregister',{pubkey:other.pubkey,identity:state.identities[other.pubkey]});
check('foreign unregister leaves owner activity',state.liveActivities.length===1);
state.peers['codex:proj']._on=false;state.peers['other:proj']._on=false;
await live.notify({type:'presence.offline'});
check('offline source is unavailable instead of idle end',payload().event==='update'&&payload()['content-state'].state==='unavailable');
const unchanged=requests.length;time+=600000;await live.notify({type:'heartbeat'});
check('elapsed clock alone causes zero pushes',requests.length===unchanged);
await beat();await beat({...heartbeat,session:'other:proj'});
const mirror=createSessionRuntime({state:{sessionPrompts:[]},markDirty(){},appendEvent(){},pushEventToStreams(){}});
await mirror.route({req:{method:'POST',data:{project:'proj',session:'chat',turns:[{idx:0,blocks:[null,{kind:'ask',toolId:'same'}]},{idx:1,blocks:[{kind:'ask',toolId:'same'}]}]}},P:'/session/chat',q:{},auth,ctx});
check('mirror asks ignore null blocks and deduplicate tool IDs',mirror.listNotificationAsks().length===1&&mirror.findNotificationAsk('proj','same')?.session==='chat');
await mirror.route({req:{method:'POST',data:{project:'proj',session:'chat',turns:[{idx:1,blocks:[{kind:'ask',toolId:'same',answer:'yes'}]}]}},P:'/session/chat',q:{},auth,ctx});
check('answered mirror ask is no longer pending',mirror.listNotificationAsks().length===0);
const liveRows=JSON.parse(JSON.stringify(state.liveActivities));
const queries=[];
const client={query:async(sql,values)=>{queries.push({sql:String(sql),values});return {rows:[]};},release(){},on(){return this;},once(){return this;}};
const pg=new PgStore({pool:{query:client.query,connect:async()=>client}});
await pg.saveDelta('local',{liveActivities:[]},state,{src:'test'});
check('PG delta persists activity registry',queries.some(q=>q.sql.includes('INSERT INTO kv')&&q.values.includes('liveActivities')));
queries.length=0;await pg.saveSnapshot('local',state);
check('PG snapshot persists activity registry',queries.some(q=>q.sql.includes('INSERT INTO kv')&&q.values.includes('liveActivities')));
const readClient={query:async sql=>({rows:String(sql).includes('MAX(id)')?[{max_id:0}]:String(sql).includes('FROM kv')?[{key:'liveActivities',value:liveRows}]:[]})};
const restored=await new PgStore({pool:{connect:async()=>({...readClient,release(){}})}}).loadSnapshot('local');
check('PG reload restores tokens and accepted state',restored.liveActivities?.[0]?.pushToken===token1&&restored.liveActivities[0].fingerprint===liveRows[0].fingerprint);

const raceDevices=[device,{...device,pubkey:other.pubkey,apns_token:'f'.repeat(64)}];
const raceState={...state,devices:raceDevices,liveActivities:[{pubkey:owner.pubkey,deviceToken:device.apns_token,activityId:'old',pushToken:token1}]};
let releaseOld;
const raceLive=createLiveActivities({state:raceState,markDirty(){},canRead:()=>true,notifier:{configured:true,sendActivity:async(_device,token)=>token===token1?new Promise(resolve=>{releaseOld=resolve;}):{status:200}}});
const pendingReplacement=raceLive.register(raceDevices[0],'new',token3);
await eventually(()=>releaseOld,'the superseded activity delivery to start');
const competing=await raceLive.register(raceDevices[1],'other',token3);
releaseOld({status:200});
const replaced=await pendingReplacement;
check('concurrent replacement cannot steal an accepted token',competing&&!replaced&&raceState.liveActivities.length===1&&raceState.liveActivities[0].pubkey===other.pubkey);

const out=resolve('.agent-bus-out');mkdirSync(out,{recursive:true});
const dir=mkdtempSync(join(out,'activities-'));
async function signed(base,path,value) {
  const body=JSON.stringify(value),method='POST';
  const headers=signRequest(owner,{method,path,body});
  const r=await fetch(base+path,{method,headers:{...headers,'content-type':'application/json'},body});
  return {status:r.status,body:await r.json()};
}
try {
  for(const mode of ['enforce','warn','off']) {
    writeFileSync(join(dir,'bus.json'),JSON.stringify(state));
    const publicPort=await freePort();
    const hub=await startTestHub({ticks:true,dir,env:{RELAY_AUTH:mode,RELAY_PUBLIC_PORT:String(publicPort),RELAY_HOST:'127.0.0.1',APNS_KEY_ID:'',APNS_PRIVATE_KEY:'',RELAY_PERSIST_RETRY_BASE_MS:'20'}});
    try {
      const path='/device/live-activity/register';
      const input={activityId:'activity-one',pushToken:token1,schemaVersion:1};
      check(`${mode}: unsigned registry denied`,(await fetch(hub.base+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)})).status===401);
      check(`${mode}: unsigned public registry denied`,(await fetch(`http://127.0.0.1:${publicPort}`+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)})).status===401);
      check(`${mode}: signed public registry reports disabled APNs`,(await signed(`http://127.0.0.1:${publicPort}`,path,input)).status===409);
      check(`${mode}: signed unregister restored activity succeeds`,(await signed(hub.base,'/device/live-activity/unregister',{activityId:'activity-one',pushToken:token1})).status===200);
      await hub.tick("persist");
      const disk=JSON.parse(readFileSync(join(dir,'bus.json'),'utf8'));
      check(`${mode}: JSON restart and unregister persist removal`,Array.isArray(disk.liveActivities)&&disk.liveActivities.length===0);
      check(`${mode}: logs omit tokens`,!hub.stderr.includes(token1));
    } finally {await hub.stop();}
  }
} finally {rmSync(dir,{recursive:true,force:true});}

live.close();raceLive.close();disabled.close();notifier.close();independent.close();
console.log(`${fail?'FAIL':'PASS'} — ${pass} passed, ${fail} failed`);
process.exitCode=fail?1:0;
