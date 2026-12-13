// D-36: explicit two-company fixture injection only. Never loaded by ordinary entry.
import {createDestinationStore} from '/assets/message-state.js';
import {mountMessageOutcomes} from '/assets/message-workspace.js';
import {createCompanyContext} from '/assets/company-context.js';
import {mountCompanySelector} from '/assets/company-selector.js';

export function bootstrapShellFixture({shell,main,configureMessageWorkspace,configurePersonalConversationIndex,configureAttentionIndex,configureTickets,setInjectedContext,route,el,linkify}) {
  const companies=[{id:'fixture-alpha',name:'Alpha fixture'},{id:'fixture-beta',name:'Beta fixture'}];
  let company=null,workspace=null,index=null,attention=null,tickets=null,holdRead=false,holdWrite=false,failWrite=false,holdList=false,failRead=false,failList=false;
  let installations=0;
  const pendingReads=[],pendingWrites=[],pendingLists=[],writes=[],reads=[],listRequests=[],ticketReads=[];
  const unread=new Map(companies.map(c=>[c.id,51]));
  const ticketData=new Map(companies.map(c=>[c.id,[73,74].map(id=>({ref:'T-'+id,kind:'task',priority:'normal',status:'in_progress',title:c.name+' ticket '+id,label:c.name+' ticket',short:c.name+' ticket',assignee:'@morgan',owner:'@manu',now:'Synthetic UI fixture',brief:'Fixture only',result:'',tags:[],items:[],command_results:[],code_refs:[],can_edit_code_refs:false,can_edit_ticket:true,can_edit_items:false,can_sign_off:false,log:{total:0,entries:[]},depends_on:[],links:[],workdirs:[]}))]));
  const store=createDestinationStore({storage:localStorage,legacyCompanyId:companies[0].id});
  const team=shell.sidebarHost.querySelector('.team-context');
  const resolveRead=()=>pendingReads.splice(0).forEach(fn=>fn());
  const resolveWrite=()=>pendingWrites.splice(0).forEach(fn=>fn());
  const gate=(held,list)=>held?new Promise(resolve=>list.push(resolve)):Promise.resolve();
  const transport={
    async read(origin,path,signal) {
      reads.push({company:origin.companyId,path});
      const label=companies.find(c=>c.id===origin.companyId)?.name;
      if(!label)throw Error('Unknown fixture company');
      const marker=holdRead?'DELAYED BEFORE SWITCH ':'';const failure=failRead;
      await gate(holdRead,pendingReads); // Deliberately ignores abort; epoch must suppress stale data.
      if(failure)throw Error('OLD COMPANY READ ERROR');
      if(path.startsWith('staff/'))return {dm:'C-1',sessions:[{id:'S-1',status:'idle',turns:1}]};
      if(path.startsWith('session/'))return [{kind:'THINKS',text:label+' private session',at:'2026-12-12T07:00:00Z'}];
      return {id:path.split('/')[1],title:label+' conversation',members:['@manu','@morgan'],ticket_refs:{'T-73':{short:ticketData.get(origin.companyId)[0].label,title:ticketData.get(origin.companyId)[0].title}},messages:[{author:'@morgan',body:marker+label+' private message T-73',created_at:'2026-12-12T07:00:00Z'}]};
    },
    async write(origin,name,args) {
      writes.push({origin:structuredClone(origin),name,args:structuredClone(args)});
      await gate(holdWrite,pendingWrites);
      if(failWrite)throw Error('Fixture send failed');
      return name==='conv_open'?'Opened C-1':'Recorded';
    },
  };
  const outcomeHost=el('div',{id:'fixture-outcomes',tabindex:0,style:'max-height:72px;overflow:auto;flex:0 0 auto;padding:0 8px;font-size:11px'});
  shell.paneHost.before(outcomeHost);
  const outcomes=mountMessageOutcomes({host:outcomeHost,store});
  const adapter={async page(origin,{mode,query,status},signal) {
    const request={companyId:origin.id,mode,query,status,started:performance.now()};listRequests.push(request);
    const label=companies.find(c=>c.id===origin.id)?.name;
    if(!label)throw Error('Unknown fixture list company');
    const marker=holdList?'DELAYED LIST ':'';const failure=failList;
    await gate(holdList,pendingLists); // Also deliberately ignores abort for epoch testing.
    if(failure)throw Error('OLD COMPANY LIST ERROR');
    const rows=[1,2].map(i=>({id:'C-'+i,title:marker+label+' '+(i===1?'Planning':'Review'),status:i===1?'open':'concluded',messages:1,kind:'chat',members:['@manu','@morgan'],tags:[],updated_at:'2026-12-12T07:0'+i+':00Z'}));
    const result={rows:rows.filter(row=>(!query||row.title.toLowerCase().includes(query.toLowerCase()))&&(!status||row.status===status)),nextCursor:null,hasMore:false};
    request.finished=performance.now();request.rowIds=result.rows.map(row=>row.id);return result;
  }};
  function install(initialCompany) {
    if(workspace)return;
    installations++;
    workspace=configureMessageWorkspace({company:initialCompany,store,transport,me:'manu',pollMs:120});
    index=configurePersonalConversationIndex({context:initialCompany,adapter,openConversation:workspace.openDestination});
    attention=configureAttentionIndex({context:initialCompany,adapter:{
      async read(origin){return {requests:[{id:'D-1',kind:'decision',status:'open',question:'Fixture approval',side_chat:'C-2'}],alerts:[{id:1,type:'fixture',body:'Fixture alert',origins:['C-2']}],unreadAlerts:unread.get(origin.id),scope:{recipient:'@manu',companyId:origin.id,companyName:origin.name}};},
      async markAllRead(origin,scope){
        if(scope.recipient!=='@manu'||scope.companyId!==origin.id||scope.companyName!==origin.name)throw Error('Fixture scope changed');
        writes.push({origin:{companyId:origin.id,companyName:origin.name},name:'markAllRead',scope});
        await gate(holdWrite,pendingWrites);unread.set(origin.id,0);
      }
    },openOrigin:({context,ref})=>{
      if(context.id!==company?.id)return;
      if(ref.startsWith('C-'))location.hash='#/conversations/'+ref;
      else location.hash='#/decisions';
    },onOutcome:outcome=>store.report({companyId:outcome.context.id,companyName:outcome.context.name,destination:{kind:'attention',id:'alerts'}},outcome.ok?'success':'error',outcome.message)});
    tickets=configureTickets({context:{...initialCompany,companyId:initialCompany.id},
      async api(path,{context,signal}){
        if(!ticketData.has(context.companyId))throw Error('Unknown fixture ticket company');
        ticketReads.push({companyId:context.companyId,path});
        const rows=ticketData.get(context.companyId);
        if(path.startsWith('tickets'))return structuredClone(rows);
        const row=rows.find(t=>t.ref===path.split('/')[1]);if(!row)throw Error('Unknown fixture ticket');return structuredClone(row);
      },
      async tool(name,args,{context}){
        if(!ticketData.has(context.companyId))throw Error('Unknown fixture ticket company');
        writes.push({origin:structuredClone(context),name,args:structuredClone(args)});
        await gate(holdWrite,pendingWrites);if(failWrite)throw Error('Fixture ticket write failed');
        const row=ticketData.get(context.companyId).find(t=>t.ref===args.ticket);if(row&&args.title)row.title=args.title;
        return 'Recorded fixture ticket write';
      },
      reportOutcome:outcome=>store.report({companyId:outcome.origin.companyId,companyName:companies.find(c=>c.id===outcome.origin.companyId)?.name,destination:{kind:'ticket',id:outcome.ticket}},outcome.status,String(outcome.result||outcome.error))
    });
  }
  const selectorHost=el('div');shell.companyHost.append(selectorHost);
  const context=createCompanyContext(companies,{read:()=>null,write:()=>null,subscribe:()=>()=>{}});
  let ready=Promise.resolve();
  const cleanupSelector=mountCompanySelector(selectorHost,context,snapshot=>{
    company=snapshot?.company||null;
    if(company)install(company);
    ready=Promise.resolve(setInjectedContext(company));
    shell.companyHost.append(selectorHost);
  });
  window.compositionFixture={get workspace(){return workspace;},get index(){return index;},get attention(){return attention;},get tickets(){return tickets;},get installations(){return installations;},store,context,companies,reads,writes,listRequests,ticketReads,unread,
    get company(){return company;},
    get pendingReadCount(){return pendingReads.length;},
    get pendingListCount(){return pendingLists.length;},
    holdLists(value){holdList=value;},failLists(value){failList=value;},failReads(value){failRead=value;},releaseLists(){holdList=false;pendingLists.splice(0).forEach(fn=>fn());},
    holdReads(value){holdRead=value;},releaseReads(){holdRead=false;resolveRead();},
    holdWrites(value){holdWrite=value;},releaseWrites(){holdWrite=false;resolveWrite();},
    failWrites(value){failWrite=value;},
    select(id){try{context.select(id);}catch(error){return error.message;}},
    async ready(){await ready;},
    disposeWorkspace(){workspace?.dispose();},
    dispose(){index?.dispose();workspace?.dispose();attention?.dispose();tickets?.dispose();cleanupSelector();context.dispose();outcomes.dispose();},
  };
  ready.then(()=>{window.compositionFixtureReady=true;});
}
