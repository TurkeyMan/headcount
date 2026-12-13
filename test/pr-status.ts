import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPrStatusCache, githubPrLink, ticketPrLinks, type PrObservation, type PrRepository } from '../src/pr-status.ts';
import { createGithubPrStatusObserver } from '../src/github-pr-status.ts';
import './pr-status-ui.mjs';
const sha=(n: number)=>String(n).repeat(40);
const policy: PrRepository={companyId:'fixture-alpha',owner:'Example',repository:'repo',repositoryId:1,
  workflowId:2,workflowPath:'.github/workflows/full-suite.yml',workflowBlob:sha(7),jobName:'Linux landing suite',appId:15368};
const link=githubPrLink('https://github.com/Example/repo/pull/3')!;
const observed=(head=sha(1)): PrObservation=>({repositoryId:1,number:3,identity:{head,base:sha(2),preview:sha(3)},state:'open'});
const flush=()=>new Promise(resolve=>setImmediate(resolve));

test('declared links reject unsafe targets and deduplicate without selecting among distinct PRs',()=>{
  for(const value of ['http://github.com/a/b/pull/1','https://user@github.com/a/b/pull/1','https://github.com.evil/a/b/pull/1',
    'https://github.com/a/b/pull/1?token=x','https://github.com/a/b/pull/1#x','https://github.com/a/b/pull/0', 'https://github.com/a/b/pull/9999999999999999999'])assert.equal(githubPrLink(value),null,value);
  assert.equal(ticketPrLinks([{pr_url:link.url},{pr_url:link.url.toLowerCase()},{pr_url:'https://github.com/Example/repo/pull/4'}]).length,2);
});
test('one registered company cache deduplicates rows, expires to neutral and preserves a usable URL',async()=>{
  let time=100,calls=0;const cache=createPrStatusCache({repositories:[policy],now:()=>time,ttlMs:100,observe:async()=>{calls++;return observed();}});
  cache.refresh(policy.companyId,[link,link]);cache.refresh(policy.companyId,[link]);await flush();
  assert.equal(calls,1);assert.equal(cache.project(policy.companyId,link).state,'open');
  assert.equal(cache.project('other-company',link).state,'unknown');assert.equal(cache.project('other-company',link).url,link.url);
  time+=101;assert.equal(cache.project(policy.companyId,link).state,'unknown');assert.equal(cache.project(policy.companyId,link).age_seconds,0);
  cache.refresh('other-company',[link]);await flush();assert.equal(calls,1);cache.dispose();
});
test('a new head immediately drops old CI; disposal rejects late results',async()=>{
  let time=0,finish: ((o: PrObservation)=>void)|undefined,update: ((o: PrObservation)=>void)|undefined,calls=0;
  const cache=createPrStatusCache({repositories:[policy],ttlMs:10,now:()=>time,observe:async(_p,_l,_s,onIdentity)=>{
    calls++;if(calls===1)return {...observed(),state:'failed',ciVerified:true};update=onIdentity;return await new Promise(resolve=>{finish=resolve;});
  }});
  cache.refresh(policy.companyId,[link]);await flush();assert.equal(cache.project(policy.companyId,link).state,'failed');
  time=11;cache.refresh(policy.companyId,[link]);await flush();update!(observed(sha(4)));
  assert.equal(cache.project(policy.companyId,link).state,'open');cache.dispose();
  finish!({...observed(),state:'failed',ciVerified:true});await flush();assert.equal(cache.project(policy.companyId,link).state,'unknown');
});
test('unknown scope does not invoke transport; queue/concurrency are bounded and failures back off',async()=>{
  let calls=0,finish: (()=>void)|undefined;
  const cache=createPrStatusCache({repositories:[policy],concurrency:1,maxQueue:2,maxEntries:2,
    observe:async()=>{calls++;return await new Promise((_resolve,reject)=>{finish=()=>reject(Error('private failure text'));});}});
  cache.refresh('unregistered',[link]);await flush();assert.equal(calls,0);
  cache.refresh(policy.companyId,[link,githubPrLink(link.url.replace('/3','/4'))!,githubPrLink(link.url.replace('/3','/5'))!]);await flush();assert.equal(calls,1);
  finish!();await flush();assert.equal(calls,2);assert.equal(cache.project(policy.companyId,link).state,'unknown');
  cache.refresh(policy.companyId,[link]);await flush();assert.equal(calls,2);cache.dispose();
});
test('a terminal result for an older identity cannot repaint after a newer identity callback',async()=>{
  let finish: ((o: PrObservation)=>void)|undefined;
  const cache=createPrStatusCache({repositories:[policy],observe:async(_p,_l,_s,update)=>{
    update(observed(sha(4)));return await new Promise(resolve=>{finish=resolve;});
  }});
  cache.refresh(policy.companyId,[link]);await flush();
  finish!({...observed(),state:'failed',ciVerified:true});await flush();
  assert.equal(cache.project(policy.companyId,link).state,'open');cache.dispose();
});

function providerFixture(change: { checkHead?: string; app?: number; parents?: string[]; blob?: string; newer?: boolean; drift?: boolean; state?: string; draft?: boolean; merged?: boolean; private?: boolean }={}) {
  let prReads=0,runsReads=0;const requests: string[]=[];
  const tuple={id:30,number:3,head:{sha:sha(1),repo:{id:10}},base:{sha:sha(2),ref:'master',repo:{id:1}}};
  const pr=()=>({...tuple,head:{...tuple.head,sha:change.drift&&prReads>1?sha(4):sha(1)},state:change.state||'open',draft:change.draft??false,merged:change.merged??false,mergeable:true,merge_commit_sha:sha(3)});
  const run=()=>({id:100,run_attempt:1,check_suite_id:9,repository:{id:1},head_repository:{id:10},workflow_id:2,event:'pull_request',head_sha:sha(1),
    path:policy.workflowPath,status:change.newer&&runsReads>1?'queued':'completed',pull_requests:[tuple]});
  const fetcher: typeof fetch=async(input,init)=>{
    const url=String(input);requests.push(url);
    assert.ok(url.startsWith('https://api.github.com/repos/Example/repo'));assert.equal(init?.method,'GET');assert.equal(init?.redirect,'error');
    assert.equal(new Headers(init?.headers).get('authorization'),null);assert.ok(init?.signal);
    let body: unknown;
    const path=new URL(url).pathname;
    if(path==='/repos/Example/repo')body={id:1,full_name:'Example/repo',private:change.private??false};
    else if(path.endsWith('/pulls/3')){prReads++;body=pr();}
    else if(path.includes('/git/commits/'))body={sha:sha(3),parents:(change.parents||[sha(2),sha(1)]).map(sha=>({sha}))};
    else if(path.includes('/contents/'))body={sha:change.blob||sha(7)};
    else if(path.endsWith('/runs')){runsReads++;body={workflow_runs:[run()]};}
    else if(path.endsWith('/jobs'))body={total_count:1,jobs:[{id:200,name:policy.jobName,run_id:100,run_attempt:1,head_sha:sha(1),status:'completed',conclusion:'failure',check_run_url:'https://api.github.com/repos/Example/repo/check-runs/300'}]};
    else if(path.endsWith('/check-runs/300'))body={id:300,name:policy.jobName,app:{id:change.app??15368},check_suite:{id:9},head_sha:change.checkHead||sha(3),status:'completed',conclusion:'failure'};
    else throw Error('Unexpected endpoint '+url);
    return new Response(JSON.stringify(body),{headers:{'content-type':'application/json'}});
  };
  return {requests,observe:createGithubPrStatusObserver({fetcher})};
}
test('failure requires exact preview parents/workflow/attempt/check/App and rechecked PR',async()=>{
  const fixture=providerFixture();const result=await fixture.observe(policy,link,new AbortController().signal,()=>{});
  assert.equal(result.state,'failed');assert.equal(result.ciVerified,true);assert.ok(fixture.requests.length<=12);
});
for(const [name,change] of Object.entries({headOnly:{checkHead:sha(1)},wrongApp:{app:1},wrongParents:{parents:[sha(1),sha(2)]},workflowChanged:{blob:sha(8)},newerAttempt:{newer:true},headChanged:{drift:true}})) {
  test('neutral/open rather than failed: '+name,async()=>{
    const result=await providerFixture(change).observe(policy,link,new AbortController().signal,()=>{});
    assert.equal(result.state,'open');assert.notEqual(result.ciVerified,true);
    if(name==='headChanged')assert.equal(result.identity.head,sha(4));
  });
}
for(const [name,change] of Object.entries({draft:{draft:true},merged:{merged:true,state:'closed'},closed:{state:'closed'}})) {
  test('PR metadata '+name+' needs no CI query',async()=>{
    const fixture=providerFixture(change);assert.equal((await fixture.observe(policy,link,new AbortController().signal,()=>{})).state,name);
    assert.equal(fixture.requests.length,2);
  });
}
test('read transport enforces response and request budgets',async()=>{
  const tooLarge=createGithubPrStatusObserver({responseBytes:1024,fetcher:async()=>new Response('x'.repeat(1025))});
  await assert.rejects(tooLarge(policy,link,new AbortController().signal,()=>{}));
  let calls=0;const budget=createGithubPrStatusObserver({requestsPerMinute:1,fetcher:async()=>{calls++;return Response.json({id:1,full_name:'Example/repo',private:false});}});
  await assert.rejects(budget(policy,link,new AbortController().signal,()=>{}));assert.equal(calls,1);
});
test('public repository identity is mandatory before any PR metadata query',async()=>{
 const fixture=providerFixture({private:true});
 await assert.rejects(fixture.observe(policy,link,new AbortController().signal,()=>{}));
 assert.equal(fixture.requests.length,1);
});
