import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {execFileSync,spawn} from 'node:child_process';
import pg from 'pg';
import {discoverPostgresBinaries} from '../dispatcher/pg-fixture.mjs';
import {startTestHub,freePort} from '../lib/test-hub.mjs';
const ROOT=resolve(import.meta.dirname,'../..');
const discovery=discoverPostgresBinaries();
const skip=discovery.status==='missing' ? discovery.reason : process.geteuid?.()===0 ? 'The private foreground Postgres fixture needs an unprivileged test process.' : false;

test('a project map survives a Postgres-backed hub restart',{skip},async()=>{
 assert.equal(discovery.status,'ok');
 const dir=mkdtempSync(join(ROOT,'.agent-bus-out/pg-map-')),data=join(dir,'data'),port=await freePort();
 let server,pool,hub;
 try{
  execFileSync(discovery.bins.initdb,['-D',data,'-U','trantor','-A','trust','--no-locale','-E','UTF8'],{timeout:20000,stdio:'ignore'});
  server=spawn(discovery.bins.postgres,['-D',data,'-h','127.0.0.1','-p',String(port),'-k',''],{stdio:['ignore','ignore','pipe']});
  let error='';server.stderr.on('data',d=>{error=(error+d).slice(-2000);});
  pool=new pg.Pool({host:'127.0.0.1',port,user:'trantor',database:'postgres',connectionTimeoutMillis:1000});
  let ready=false;
  for(let i=0;i<100&&!ready;i++){
   assert.equal(server.exitCode,null,error);
   try{await pool.query('SELECT 1');ready=true;}catch{await new Promise(r=>setTimeout(r,50));}
  }
  assert.ok(ready,'private Postgres starts');
  const env={RELAY_STORE:'pg',RELAY_DATABASE_URL:`postgres://trantor@127.0.0.1:${port}/postgres`,RELAY_AUTH:'off',RELAY_ORG_ID:'map-restart'};
  hub=await startTestHub({dir:join(dir,'hub'),env});
  const map=JSON.parse(readFileSync(join(ROOT,'test/fixtures/project-map.json')));
  const posted=await fetch(hub.base+'/project-map',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(map)});
  assert.equal(posted.status,200,await posted.text());
  await hub.stop();hub=null;
  hub=await startTestHub({dir:join(dir,'hub'),env});
  const response=await fetch(hub.base+`/project-map?project=${map.project}`);
  assert.equal(response.status,200);assert.deepEqual((await response.json()).map,map);
 }finally{
  if(hub)await hub.stop();
  if(pool)await pool.end();
  if(server&&server.exitCode===null){
   const stopped=new Promise(r=>server.once('close',r));
   server.kill('SIGTERM');const timer=setTimeout(()=>server.kill('SIGKILL'),5000);
   await stopped;clearTimeout(timer);
  }
  rmSync(dir,{recursive:true,force:true});
 }
});
