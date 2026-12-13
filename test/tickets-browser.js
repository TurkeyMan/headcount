import {createTicketsView} from '/tickets.js';
const $=s=>document.querySelector(s), copy=v=>structuredClone(v);
const base={kind:'task',priority:'normal',status:'in_progress',title:'Confirm the ticket workflow',label:'ticket checks',assignee:'@coder',owner:'@owner',now:'Run the editor and evidence checks',brief:'Full brief with T-2 and C-1.\nThis secondary material is available by keyboard and tap.',result:'',tags:['harness','web-ui'],project:'P:harness',milestone:'M-1',due_at:'2026-12-20',spend:{turns:2,unpriced:1,uncounted:0,cost_usd:0.12,tokens_in:20,tokens_out:10,cache_read:4,cache_write:0},parent:null,origin:null,depends_on:[],links:[{ref:'C-1',title:'Recorded decision',note:'why this changed'}],workdirs:['D:\\isolated\\ticket-checkout'],items:[],command_results:[],code_refs:[],can_edit_code_refs:true,log:{total:1,entries:[{at:'2026-12-12T01:00:00Z',by:'@owner',body:'Scope confirmed; keep reasons and evidence.'}]}};
base.spend.api_estimate={scope:'fixture-ticket',turns:1,usd:2.5,covered_turns:1,unsupported_turns:0,missing_token_turns:0,omitted_write_tokens:10,assumptions:'Synthetic estimate fixture; hypothetical pricing, not billing or quota.',rate_version:'synthetic-fixture-v1',models:[{model:'fixture-priced-model',turns:1,usd:2.5,rates:{input:2,cached_input:.1,output:10},source:'https://example.org/fixture-model'}],subscription_source:'https://example.org/fixture-subscription'};
const fixtures={
  'T-1':{...base,ref:'T-1',kind:'epic',title:'Ticket presentation delivery',items:[{id:1,kind:'scope',state:'open',text:'Deliver quieter task presentation',sub:{ref:'T-2',title:'Task rendering',short:'task rendering',status:'in_progress',assignee:'@coder'}},{id:2,kind:'risk',state:'open',text:'Unresolved blocker: review permissions need confirmation',outcome:'Waiting on owner decision'},{id:3,kind:'consideration',state:'struck',text:'Remove all logs',outcome:'Logs are required for auditability'},{id:4,kind:'check',state:'done',text:'Read preservation contracts',outcome:'C-316 / C-317 / C-318'}]},
  'T-2':{...base,ref:'T-2',title:'Task rendering',items:[{id:5,kind:'check',state:'open',text:'Verify retained command evidence'}],command_results:[{id:1,item_id:5,exit_code:1,command:'npm run build <script>literal</script> '+'long-command-'.repeat(30),cwd:'D:\\isolated\\'+'working-directory-'.repeat(25),by:'@coder',session_id:23,started_at:'2026-12-12T01:00:00Z',ended_at:'2026-12-12T01:00:01Z',original_bytes:200000,retained_bytes:65536,tail:'HEAD\n[134464 bytes omitted]\nTAIL <script>literal</script>',note:'Failure output retained.',screenshot_mime:'image/svg+xml'}],code_refs:[{id:1,version:1,repo_url:'https://github.com/example/repo',branch:'ticket/T-103',branch_url:'https://github.com/example/repo/tree/ticket/T-103',pr_url:'https://github.com/example/repo/pull/42',pr_label:'#42',base_ref:'master',title:'<script>literal</script>'},{id:2,version:1,local_path:'D:\\isolated\\repo',branch:'branch-only'},{id:3,version:1,repo_url:'https://example.org/repo',pr_url:'https://example.org/review/43',pr_label:'https://example.org/review/43'}]},
  'T-3':{...base,ref:'T-3',status:'blocked',title:'Blocked task awaiting owner',now:'Waiting on @owner: approve the proposed scope',depends_on:[{ref:'T-2',short:'task rendering',title:'Task rendering',status:'in_progress'}],items:[{id:6,kind:'risk',state:'open',text:'Unresolved blocker: missing scope approval',outcome:'Owner must decide before implementation'}]},
  'T-4':{...base,ref:'T-4',status:'done',title:'Completed task',now:'Signed off',result:'Delivered and independently reviewed; evidence R-1 retained.',items:[{id:7,kind:'check',state:'done',text:'Verify completed workflow',outcome:'Independent review PASS C-1'},{id:8,kind:'scope',state:'struck',text:'Discard evidence',outcome:'Retaining evidence is required'}]},
};
let denied=false, failure='', pendingRead=null, pendingWrite=null, revision=0;
const calls=[],outcomes=[];
const delay=()=>new Promise(resolve=>setTimeout(resolve,0));
const dataFor=ref=>{const data=copy(fixtures[ref]);data.spend.api_estimate.scope='ticket-'+ref;return {...data,can_edit_code_refs:!denied,log:{...data.log,total:1+revision}};};
const options={sidebarHost:$('#sidebar'),detailHost:$('#detail'),context:{companyId:'home'},pollMs:60000,
  api:async(path,{context})=>{
    if(pendingRead){const hold=pendingRead;pendingRead=null;return new Promise((resolve,reject)=>hold({resolve,reject,path,context}));}
    if(failure==='read')throw new Error('Fixture read failed');
    if(path.startsWith('tickets'))return Object.keys(fixtures).filter(id=>path.includes('all=1')||fixtures[id].status!=='done').map(id=>dataFor(id));
    return dataFor(path.split('/')[1]);
  },
  tool:async(name,args,{context})=>{
    calls.push({name,args:copy(args),origin:copy(context)});
    if(pendingWrite){const hold=pendingWrite;pendingWrite=null;await new Promise((resolve,reject)=>hold({resolve,reject}));}
    if(failure==='write')throw new Error('Fixture authorization denied');
    if(failure==='stale')throw new Error('Reference changed; reopen with current version');
    revision++;
    if(name==='ticket_create')return 'T-5 created';
    return 'Saved';
  },
  reportOutcome:o=>outcomes.push(o),onNavigate:r=>{history.replaceState(null,'',`#/tickets/${r.ticketId||''}${r.includeClosed?'/all':''}`);},
};
let view=createTicketsView(options);
await view.navigate({ticketId:'T-1'});
document.querySelectorAll('[data-ticket]').forEach(button=>button.onclick=()=>view.navigate({ticketId:button.dataset.ticket,includeClosed:true}));
$('#denied').onclick=()=>{denied=!denied;revision++;view.refresh();};
const button=(label,root=document)=>[...root.querySelectorAll('button')].find(n=>n.textContent===label);
const input=name=>document.querySelector(`dialog [name="${name}"]`);
const submit=async()=>{const form=$('dialog form');form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));await delay();await delay();};
const click=async(label,root)=>{const b=button(label,root);if(!b)throw new Error('Missing button '+label);b.click();await delay();};
const openDetails=label=>{const s=[...$('#detail').querySelectorAll('summary')].find(n=>n.textContent.startsWith(label));if(!s)throw new Error('Missing details '+label);s.parentElement.open=true;return s.parentElement;};
async function run(){
  const checks=[];const check=(ok,label)=>{checks.push({label,pass:!!ok});if(!ok)throw new Error(label);};
  $('#status').textContent='RUNNING assertions';
  window.ticketTestReport={pass:null,checks,viewport:{width:innerWidth,height:innerHeight}};
  try{
    denied=false;failure='';await view.navigate({ticketId:'T-1',includeClosed:false});
    check($('#detail h1').textContent==='Ticket presentation delivery','Epic identity/title');
    check($('#detail').innerText.includes('Unresolved blocker')&&$('#detail').innerText.includes('Waiting on owner decision'),'Open blocker and reason visible');
    check($('#detail a[href="#/tickets/T-2"]'),'Epic child target retained');
    check(![...$('#detail').querySelectorAll('details')].find(n=>n.querySelector('summary')?.textContent==='Brief').open,'Brief secondary');
    const history=openDetails('1 completed / struck');await delay();
    check(history.innerText.includes('Logs are required for auditability'),'Struck outcome reachable');
    await click('Edit ticket');input('title').value='Typing survives polling';revision++;await view.refresh();
    check(input('title').value==='Typing survives polling','Editor input survives changed-data refresh');
    failure='write';await submit();check($('dialog').textContent.includes('authorization denied')&&input('title').value==='Typing survives polling','Save error preserves input');
    check(Object.keys(calls.at(-1).args).sort().join(',')==='ticket,title','Ticket update changed fields only');
    const before=calls.length;await click('Cancel');check(!$('dialog')&&calls.length===before,'Cancel no mutation');failure='';
    await click('Edit ticket');await view.navigate({ticketId:'T-2'});check(!$('dialog'),'Navigation removes editor');
    check($('#detail').textContent.includes('ticket/T-103')&&$('#detail').textContent.includes('#42'),'Branch/PR identity by result');
    const source=openDetails('Source details');check(source.textContent.includes('declared pointer'),'Declared pointer not landing proof');
    openDetails('Ticket details');const estimate=$('#detail .apiestimate');
    check(estimate.textContent.includes('API-equivalent estimate — partial')&&estimate.textContent.includes('writes excluded')&&$('#detail .ticket-metadata').textContent.includes('$0.1200 reported'),'Reported cost and separate partial estimate retained');
    estimate.open=true;await delay();revision++;await view.refresh();check($('#detail .apiestimate').open,'Estimate expansion survives changed-data poll');
    await view.setContext({companyId:'cost-other'});await view.navigate({ticketId:'T-2'});openDetails('Ticket details');check(!$('#detail .apiestimate').open,'Estimate expansion isolated from other company');
    await view.setContext({companyId:'home'});check($('#detail .apiestimate').open,'Original company estimate expansion restored');
    check([...document.querySelectorAll('#detail a[target="_blank"]')].every(a=>a.rel.includes('noopener')),'Safe external source targets');
    await click('R-1');check($('#command-result-1').open,'Item evidence button opens exact result');
    check($('#command-result-1').textContent.includes('<script>literal</script>')&&!$('#detail script'),'Evidence literal text');
    check($('#command-result-1 a[download]').getAttribute('download')==='R-1.txt','Evidence download filename');
    const log=await(await fetch($('#command-result-1 a[download]').href)).text();check(log.includes('bytes omitted')&&log.includes('HEAD')&&log.includes('TAIL'),'Retained log head/tail marker');
    const image=$('#command-result-1 img');await new Promise((resolve,reject)=>{if(image.complete&&image.naturalWidth)return resolve();image.onload=resolve;image.onerror=reject;});
    check(image.naturalWidth===1200&&image.getBoundingClientRect().width<=$('#command-result-1').getBoundingClientRect().width,'Wide screenshot constrained');
    const refEdit=[...document.querySelectorAll('#detail .code-refs button')].find(b=>b.textContent==='Edit');refEdit.click();await delay();
    check($('dialog').getAttribute('aria-label').includes('code reference'),'Code ref accessible dialog');
    const refInput=$('dialog input');refInput.value='https://github.com/example/changed';failure='stale';await submit();
    check($('dialog').textContent.includes('changed; reopen')&&refInput.value.includes('/changed'),'Code ref stale failure preserves values');
    check(calls.at(-1).args.reference===1&&calls.at(-1).args.version===1,'Code ref row/version payload');
    await click('Cancel');failure='';denied=true;revision++;await view.refresh();
    check(!button('Add code reference')&&!$('#detail .code-refs button'),'Denied code-ref controls hidden');denied=false;
    await click('Add item');input('kind').value='check';input('text').value='New check';input('reason').value='Needed';await submit();
    check(calls.at(-1).name==='item_add'&&calls.at(-1).args.on==='T-2'&&calls.at(-1).args.kind==='check','Add item tool payload');
    const itemEdit=$('#detail [aria-label="Edit item #5"]');itemEdit.click();await delay();input('state').value='done';input('reason').value='Verified';input('outcome').value='';const beforeProof=calls.length;await submit();
    check(calls.length===beforeProof&&$('dialog').textContent.includes('Give an outcome'),'Completed check requires proof');input('outcome').value='R-1';await submit();
    check(calls.at(-1).args.item===5&&calls.at(-1).args.reason==='Verified'&&calls.at(-1).args.outcome==='R-1','Item reason/proof payload');
    await click('New ticket');check(['scope','risk','consideration','check'].every(n=>input(n)),'New ticket all four item kinds');await click('Cancel');
    await view.navigate({ticketId:'T-3',includeClosed:true});check($('#detail').innerText.includes('Owner must decide before implementation'),'Blocked required action remains visible');
    await click('Sign off');input('result').value='Verified complete';await submit();check(calls.at(-1).args.status==='done'&&calls.at(-1).args.result==='Verified complete','Sign off tool payload');
    await view.navigate({ticketId:'T-4',includeClosed:true});check($('#detail').innerText.includes('Delivered and independently reviewed')&&!button('Sign off'),'Completed result visible / no sign off');
    openDetails('1 completed / struck');await delay();check($('#detail').innerText.includes('Retaining evidence is required'),'Completed struck reason retained');
    $('#sidebar input[type=search]').value='Completed';$('#sidebar input[type=search]').dispatchEvent(new Event('input'));view.suspend();await view.resume();
    check(view.snapshot().query==='Completed'&&view.snapshot().ticketId==='T-4'&&view.snapshot().includeClosed,'Filter/selection survives suspend/resume');
    let stale;pendingRead=o=>{stale=o;};const old=view.refresh();await delay();await view.setContext({companyId:'other'});stale.resolve([{...dataFor('T-1'),title:'STALE COMPANY SECRET'}]);await old;
    check(!document.body.textContent.includes('STALE COMPANY SECRET')&&view.snapshot().companyId==='other','Late previous-company success rejected');
    let staleError;pendingRead=o=>{staleError=o;};const oldError=view.refresh();await delay();await view.setContext({companyId:'home'});staleError.reject(new Error('STALE COMPANY ERROR'));await oldError;
    check(!document.body.textContent.includes('STALE COMPANY ERROR'),'Late previous-company error rejected');
    await view.navigate({ticketId:'T-2'});await click('Edit ticket');input('title').value='Accepted at origin';let write;pendingWrite=o=>{write=o;};const save=submit();await delay();view.dispose();write.resolve();await save;
    check(outcomes.at(-1).origin.companyId==='home'&&outcomes.at(-1).origin.ticketId==='T-2'&&outcomes.at(-1).status==='success','Accepted write outcome survives controller disposal');
    check(!$('#sidebar').children.length&&!$('#detail').children.length&&!$('dialog'),'Disposal clears DOM/dialogs');
    view=createTicketsView(options);await view.navigate({ticketId:'T-2',includeClosed:true});await click('R-1');
    check(document.documentElement.scrollWidth<=innerWidth+1,'No page horizontal overflow');
    window.ticketTestReport={pass:true,checks,viewport:{width:innerWidth,height:innerHeight},calls,outcomes};
    $('#status').textContent=`PASS ${checks.length} checks at ${innerWidth}px`;
  }catch(error){window.ticketTestReport={pass:false,checks,error:String(error.stack||error),calls,outcomes};$('#status').textContent='FAIL '+error.message;}
  $('#report').textContent=JSON.stringify(window.ticketTestReport,null,2);
}
$('#run').onclick=run;
async function selectScenario(name){
  const names=['epic','task','blocked','completed','editor-error','code-ref-stale','cost-estimate'];
  if(!names.includes(name))throw new Error('Unknown capture scenario '+name);
  // Fresh state makes capture selection independent of earlier assertion/filter runs.
  view.dispose();denied=false;failure='';revision=0;
  view=createTicketsView(options);
  const ticketId={epic:'T-1',task:'T-2',blocked:'T-3',completed:'T-4','editor-error':'T-2','code-ref-stale':'T-2','cost-estimate':'T-2'}[name];
  await view.navigate({ticketId,includeClosed:true});
  if(name==='task'){
    await click('R-1');
    $('#detail').querySelectorAll('.code-refs details').forEach(node=>node.open=true);
  }
  if(name==='completed')$('#detail').querySelectorAll('.ticket-items details').forEach(node=>node.open=true);
  if(name==='cost-estimate'){openDetails('Ticket details');$('#detail .apiestimate').open=true;}
  if(name==='editor-error'){
    await click('Edit ticket');input('title').value='Entered title retained after rejection';failure='write';await submit();failure='';
  }
  if(name==='code-ref-stale'){
    [...document.querySelectorAll('#detail .code-refs button')].find(node=>node.textContent==='Edit').click();await delay();
    $('dialog input').value='https://github.com/example/retained-input';failure='stale';await submit();failure='';
  }
  const capture={scenario:name,selectedTicket:view.snapshot().ticketId,title:$('#detail h1')?.textContent,
    status:$('#detail .ticket-identity .st')?.textContent,editor:$('dialog')?.getAttribute('aria-label')||null,
    error:$('dialog [role="alert"]')?.textContent||'',estimateLabel:$('#detail .apiestimate summary')?.textContent||null,estimateExpanded:$('#detail .apiestimate')?.open||false,viewport:{width:innerWidth,height:innerHeight}};
  window.ticketCaptureState=capture;
  $('#status').textContent=`CAPTURE ${name} · ${capture.selectedTicket} · ${capture.status}${capture.editor?' · '+capture.editor:''}`;
  return capture;
}
window.ticketFixture={view:()=>view,fixtures,calls,outcomes,run,selectScenario};
const params=new URL(location.href).searchParams;
if(params.has('run'))await run();
else if(params.has('scenario'))await selectScenario(params.get('scenario'));
