import test from 'node:test';
import assert from 'node:assert/strict';
import { rateLimitedCall, retryAfterMs } from '../../lib/project-map/naming-retry.mjs';

test('rate limits wait as requested and retry identical input without losing the batch', async () => {
  let now=0, calls=0;
  const pauses=[], inputs=[];
  const call=rateLimitedCall(async input=>{
    calls++; inputs.push(input);
    return calls===1 ? {ok:false,stderr:'429 Too Many Requests. Retry-After: 2'} : {ok:true,stdout:'named'};
  },{now:()=>now,sleep:async ms=>{now+=ms;},onPause:p=>pauses.push(p)});
  assert.deepEqual(await call('same source batch'),{ok:true,stdout:'named'});
  assert.deepEqual(inputs,['same source batch','same source batch']);
  assert.equal(now,2000);
  assert.match(pauses[0].reason,/paused/);
  assert.equal(pauses.at(-1),null);
});

test('retry-after supports seconds, dates, and provider prose',()=>{
  assert.equal(retryAfterMs({headers:{'retry-after':'3'}},0,0),3000);
  assert.equal(retryAfterMs({headers:{'retry-after':'Thu, 01 Jan 1970 00:01:00 GMT'}},0,0),60000);
  assert.equal(retryAfterMs({stderr:'try again in 1.5 minutes'},0),90000);
  assert.equal(retryAfterMs({stderr:'retry after 500ms'},0),500);
});

test('successful descriptions mentioning rate limits do not trigger retries',async()=>{
  const expected={ok:true,stdout:'{"files":{"a":{"summary":"Handles 429 rate limits"}}}'};
  const call=rateLimitedCall(async()=>expected,{sleep:()=>assert.fail('must not pause')});
  assert.equal(await call('input'),expected);
});

test('a refusal without a retry time gives the provider a full cooldown',()=>{
  assert.equal(retryAfterMs({stderr:'429 Too Many Requests'},0),60000);
  assert.equal(retryAfterMs({stderr:'429 Too Many Requests'},1),120000);
  assert.equal(retryAfterMs({stderr:'429 Too Many Requests'},5),300000);
});

test('a rate-limit pause also holds another worker before its next request',async()=>{
  let now=0, requests=0;
  const sleepers=[];
  const call=rateLimitedCall(async()=>{
    requests++;
    return requests===1 ? {ok:false,stderr:'429 Retry-After: 2'} : {ok:true};
  },{now:()=>now,sleep:()=>new Promise(resolve=>sleepers.push(resolve))});
  const first=call('first');
  await new Promise(resolve=>setImmediate(resolve));
  const second=call('second');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(requests,1,'both workers wait for the same provider cooldown');
  now=2000;
  for(const resolve of sleepers) resolve();
  const results=await Promise.all([first,second]);
  assert.equal(requests,3);
  assert.ok(results.every(result=>result.ok));
});
