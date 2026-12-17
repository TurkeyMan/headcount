import { disposableHome } from './fixtures/disposable-home.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { seedModelCatalog } from './fixtures/model-catalog.ts';
import type { CodexServer } from '../src/accounts.ts';

const root = disposableHome('harness-session-import-');
process.env.HARNESS_HOME = join(root, 'company');
for (const key of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[key];
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { CompanyContext } = await import('../src/company.ts');
const { SessionImports, forkClaudeSession } = await import('../src/external-session-import.ts');
const { Host } = await import('../src/host.ts');
const { nativeSessionProfile } = await import('../src/native-session-profile.ts');
const { recordsFor } = await import('../src/records.ts');

const h = new Harness(new DB(new CompanyContext(process.env.HARNESS_HOME)));
const other = new Harness(new DB(new CompanyContext(join(root, 'other-company'))));
try {
  const manager = h.hire({ handle: 'owner', kind: 'human' });
  const peerOwner = other.hire({ handle: 'other', kind: 'human' });
  h.definePosition({ slug: 'pool', title: 'Import pool', kind: 'worker', role_prompt: 'Fixture role guidance' });
  h.definePosition({ slug: 'agent-manager', title: 'Agent manager', can_manage: true });
  const agent = h.hire({ handle: 'agent', kind: 'agent', position: 'agent-manager' });
  h.setPeerCompanyHomes([other.context.home]);
  const repo = join(root, 'external-workspace');
  const profile = join(root, 'claude-profile');
  for (const dir of [repo, profile]) mkdirSync(dir);
  const cwd = realpathSync.native(repo);
  const defaultCodexHome = join(root, 'default-codex-profile');
  mkdirSync(defaultCodexHome);
  process.env.CODEX_HOME = defaultCodexHome;
  const model = { codex: 'gpt-fixture', claude: 'claude-fixture' };
  for (const provider of ['codex', 'claude'] as const) {
    const a = h.defineAccount({ name: provider, provider, ...(provider === 'claude' ? { kind: 'config_dir', value: profile } : {}) });
    h.setAccountUsage(a.id, { ok:true, checked_at:new Date().toISOString(), windows:[], default_model:model[provider],
      models:[{id:model[provider],effort_levels:['low','high']}] });
  }
  seedModelCatalog(other, 'claude', model.claude);
  other.definePosition({ slug:'pool', title:'Other pool', kind:'worker' });
  const peer = other.importWorker({ by:peerOwner.id, position:'pool', handle:'peer', name:'Peer session',
    account:'claude', source:'owned-elsewhere', model:model.claude, effort:null, profile:nativeSessionProfile(other.account('claude')), cwd:null });
  assert.ok(peer.session);
  const cancelled = other.importWorker({ by:peerOwner.id, position:'pool', handle:'cancelled', name:'Cancelled import',
    account:'claude', source:'cancelled-import', model:model.claude, effort:null, profile:nativeSessionProfile(other.account('claude')), cwd:null });
  other.closeSession(Number(cancelled.session.slice(2)));

  const source = { codex: randomUUID(), claude: randomUUID() }, fork = { codex:randomUUID(), claude:'' };
  const projectPath = join(profile, 'projects', recordsFor(h.context).claudeProjectDir(cwd));
  mkdirSync(projectPath, { recursive:true });
  const sourceFile = join(projectPath, source.claude + '.jsonl');
  const original = JSON.stringify({type:'user',uuid:randomUUID(),parentUuid:null,isSidechain:false,sessionId:source.claude,cwd,
    timestamp:new Date().toISOString(),message:{role:'user',content:'Preserved native history'}}) + '\n';
  writeFileSync(sourceFile,original);
  let requests = 0;
  const imports = new SessionImports([other], async (_h, a) => {
    requests++;
    return [
      { id: source[a.provider as 'codex' | 'claude'], title:'Found session', cwd, model:model[a.provider as 'codex' | 'claude'], effort:'high' },
      { id: 'service-owned', cwd: join(h.context.homesDir, 'S-9-sample') },
      { id: 'peer-owned', cwd: join(other.context.homesDir, 'S-5-sample') },
      { id: 'owned-elsewhere', cwd },
      { id: 'protected', cwd: h.context.home },
      { id: 'cancelled-import', cwd },
    ];
  }, join(root, 'unrelated-checkout'));
  await assert.rejects(imports.list(h, agent.id, 'claude'), /human manager/);
  await assert.rejects(imports.import(h, agent.id, {}), /human manager/);
  assert.equal(requests, 0);
  const rows = await imports.list(h, manager.id, 'claude');
  assert.deepEqual(rows.map(s=>[s.id,s.launch]), [[source.claude,'original'],['protected','unavailable'],['cancelled-import','original']]);

  for (const provider of ['codex', 'claude'] as const) {
    const initialAccount = h.account(provider);
    const originalRow = (await imports.list(h, manager.id, provider)).find(row => row.id === source[provider])!;
    const pick = {position:'pool',name:`Imported ${provider}`,handle:`imported-${provider}`,account:provider,id:source[provider],
      profile:originalRow.profile,cwd,launch:'original',confirmed:true};
    const replacement = join(root, provider + '-replacement');
    const changeProfile = () => h.defineAccount({name:provider,kind:'config_dir',value:replacement});
    const restoreProfile = () => {
      h.defineAccount({name:provider,kind:initialAccount.kind,value:initialAccount.value});
      h.setAccountUsage(initialAccount.id, JSON.parse(initialAccount.usage_json!));
    };
    assert.equal(changeProfile().id, initialAccount.id, 'editing the profile retains the account ID');
    await assert.rejects(imports.import(h, manager.id, pick), /profile changed.*reimport/i);
    restoreProfile();
    await assert.rejects(imports.import(h, manager.id, {...pick,cwd:root}), /changed/);
    const result = await imports.import(h, manager.id, pick), worker = h.staff(result.worker.slice(1)), sid = Number(result.session.slice(2));
    await assert.rejects(imports.import(h, manager.id, {...pick,name:'Duplicate',handle:'duplicate'}), /changed/);
    assert.deepEqual(h.additionalWorkdirs(manager.id,'worker',worker.id).configured,[cwd]);
    assert.equal(h.session(sid).model,model[provider]);
    assert.equal(h.session(sid).effort,'high');
    assert.equal(h.session(sid).import_pending,1);
    let prompts = 0, forks = 0, runtimeStarts = 0;
    const host = new Host(h,{codexSandbox:'confined',log:()=>{},backends:{
      forkClaude: async (env,id,dir)=>{
        assert.equal(id,source.claude);assert.equal(dir,cwd);runtimeStarts++;forks++;
        fork.claude=await forkClaudeSession(env,id,dir);
        assert.notEqual(fork.claude,id);
        return fork.claude;
      },
      query: (({options,prompt}:any)=>(async function*(){
        prompts++;
        assert.equal(options.cwd,cwd);
        assert.equal(options.resume,fork.claude);
        assert.equal(options.effort,'high');
        assert.ok(options.additionalDirectories.includes(h.session(sid).home_dir));
        assert.ok(options.mcpServers.harness);
        assert.match(options.systemPrompt.append,/Fixture role guidance/);
        assert.ok((await options.sessionStore.load({sessionId:fork.claude})).length);
        const input=(await prompt[Symbol.asyncIterator]().next()).value;
        if(prompts===1) assert.match(input.message.content,/imported into Headcount.*rest_note/s);
        yield {type:'system',subtype:'init',model:model.claude,session_id:fork.claude};
        yield {...input,isReplay:true};
        yield {type:'result',subtype:'success',is_error:false,result:'',user_message_uuids:[input.uuid]};
      })()) as any,
      codex: ()=>{
        runtimeStarts++;
        let exit!:()=>void;
        const srv = {stderr:'',async init(){},onNotify:(_method:string,_params:object)=>{},
          exited:new Promise<void>(resolve=>{exit=resolve}),kill(){exit();},
          async request(method:string,params:any){
            if(method==='thread/fork'||method==='thread/resume'){
              assert.equal(params.cwd,cwd);
              assert.match(params.developerInstructions,/Fixture role guidance/);
              assert.equal(params.threadId,method==='thread/fork'?source.codex:fork.codex);
              if(method==='thread/fork') forks++;
              return {thread:{id:fork.codex},model:model.codex};
            }
            if(method==='turn/start'){
              prompts++;
              assert.equal(params.effort,'high');
              assert.ok(params.sandboxPolicy.writableRoots.includes(h.session(sid).home_dir));
              assert.ok(params.sandboxPolicy.writableRoots.includes(cwd));
              if(prompts===1) assert.match(params.input[0].text,/imported into Headcount.*rest_note/s);
              setImmediate(()=>srv.onNotify('turn/completed',{threadId:fork.codex,turn:{id:'turn',status:'completed'}}));
              return {turn:{id:'turn'}};
            }
            return {};
          }};
        return srv as unknown as CodexServer;
      },
    }});
    assert.equal(h.session(sid).import_profile, originalRow.profile);
    changeProfile();
    await host.runTurn(sid);
    assert.equal(runtimeStarts, 0, 'an account profile change is refused before opening the replacement runtime');
    assert.equal(forks, 0);
    assert.equal(h.session(sid).status, 'queued');
    assert.equal(h.session(sid).sdk_session_id, null);
    assert.match(h.staff(worker.id).start_error!, /profile changed.*reimport/i);
    restoreProfile();
    if (provider === 'codex') {
      process.env.CODEX_HOME = replacement;
      try {
        await host.runTurn(sid);
        assert.equal(runtimeStarts, 0, 'the default account still pins the resolved CODEX_HOME');
        assert.match(h.staff(worker.id).start_error!, /profile changed.*reimport/i);
      } finally {
        process.env.CODEX_HOME = defaultCodexHome;
      }
    }
    await host.runTurn(sid);
    assert.equal(h.session(sid).error,null);
    assert.equal(h.session(sid).sdk_session_id,fork[provider]);
    assert.equal(h.session(sid).import_pending,0);
    assert.equal(h.queuePrompt(worker.id,'Second turn'),sid);
    await host.runTurn(sid);
    assert.equal(h.session(sid).error,null);
    assert.equal(prompts,2);
    assert.equal(forks,1);
    assert.ok(h.session(sid).home_dir!.startsWith(h.context.homesDir));
    for(const file of ['AGENTS.md','package.json']) assert.equal(existsSync(join(cwd,file)),false);
    h.saveAdditionalWorkdirs(manager.id,'worker',worker.id,[],1);
    h.queuePrompt(worker.id,'Third turn');
    await host.runTurn(sid);
    assert.equal(prompts,2);
    assert.match(h.staff(worker.id).start_error!,/personal grant was removed/);
    await host.stop();
  }
  assert.equal(readFileSync(sourceFile,'utf8'),original);
  console.log('PASS account-scoped listing and filtering, human authorization, native fork and resume, orientation, cwd grant and revocation');
} finally {
  h.db.raw.close();
  other.db.raw.close();
  rmSync(root,{recursive:true,force:true});
}
