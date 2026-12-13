// Reviewed create-only contract; explicit backend root selects the exact composed source. No Host/provider/native launch.
import {createServer} from 'node:http';import {mkdtempSync,mkdirSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join,resolve,dirname} from 'node:path';import {fileURLToPath,pathToFileURL} from 'node:url';
const here=dirname(fileURLToPath(import.meta.url));
export async function startRoleCreateBackend(){
 const backend=resolve(process.env.T145_BACKEND_ROOT||join(here,'../../role-create-backend'));
 const load=name=>import(pathToFileURL(join(backend,'src',name)).href);
 const [{CompanyContext},{CompanyRegistry},{CompanyApplication},{AdmissionAuthority,initialAdmissionState},{DisposableAuthorityStore},{DB},{Harness},{callTool}]=await Promise.all(
  ['company.ts','company-registry.ts','company-application.ts','admission.ts','disposable-authority-store.ts','db.ts','harness.ts','tools.ts'].map(load));
 const root=realpathSync.native(mkdtempSync(join(tmpdir(),'t145-management-'))),homes=new Map(),grants=new Set(),commands=[],http=[];
 const companies=[{id:'openwatt',name:'OpenWatt'},{id:'beautifulcode',name:'BeautifulCode'}];
 let app,store,server,origin,active=true,dispatches=0,nextAck='normal',nextReadHold=null,fallback;
 const writeGates=[],ackGates=[],readGates=[];let holdWrites=false,writeGrant=true,outcomeGrant=true,beforeExecute=null,oldTransport=false;const grantsSeen=[];
 const grantKey=request=>JSON.stringify([request.company,request.principal,request.staffId,request.resource,request.target]);
 const key=(company,resource,target='*')=>grantKey({company,principal:'synthetic-user',staffId:homes.get(company).staff('operator').id,resource,target});
 const grant=(company,resource,target='*',enabled=true)=>{const k=key(company,resource,target);if(enabled)grants.add(k);else grants.delete(k);};
 try{
  for(const company of companies){
   const dir=join(root,company.id);mkdirSync(dir);const h=new Harness(new DB(new CompanyContext(dir,company.id)));homes.set(company.id,h);
   h.definePosition({slug:'manager',title:'Manager',can_manage:true});h.hire({handle:'operator',kind:'human',position:'manager'});
   for(const name of ['first','second']){const a=h.defineAccount({name,provider:'claude',kind:'default'});h.setAccountUsage(a.id,{ok:true,checked_at:new Date().toISOString(),models:[{id:'claude-sonnet-5-5',name:company.name+' model'}],default_model:'claude-sonnet-5-5',windows:[]});}
   h.definePosition({slug:'same-role',title:company.name+' role',account:'first',model:'claude-sonnet-5-5',description:'Granted description '+company.id,role_prompt:'GRANTED_ROLE_PROMPT_'+company.id});
   h.ctxSet(h.staff('operator'),'same-role','guide','GRANTED_CONTEXT_'+company.id);
   h.defineProject({by:h.staff('operator').id,slug:'same',name:company.name+' project',description:'PRIVATE_DESCRIPTION_MARKER PRIVATE_TICKET_MARKER',lead:'operator'});
   for(const resource of ['state','positions','projects','accounts'])grant(company.id,resource);
   grant(company.id,'role-editor','same-role');grant(company.id,'role-runtime','same-role');
  }
  const registry=new CompanyRegistry('t145-synthetic',companies.map(c=>({id:c.id,label:c.name,home:homes.get(c.id).context.home,enabled:true,principals:['synthetic-user']})));
  store=DisposableAuthorityStore.createNew(join(root,'authority.sqlite'),registry.revision,initialAdmissionState({globalCap:0,companyCaps:{openwatt:0,beautifulcode:0},identities:{},signIns:{}}));
  const authority=new AdmissionAuthority(store),fence=authority.claim('t145-owned-fixture');
  let oldHandle;server=createServer(async(req,res)=>{if(oldTransport&&oldHandle&&await oldHandle(req,res))return;if(app&&await app.handle(req,res))return;if(fallback&&await fallback(req,res))return;res.writeHead(404);res.end();});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));origin='http://127.0.0.1:'+server.address().port;
  app=new CompanyApplication({registry,homes,authenticate:credential=>active&&credential==='synthetic-credential'?{id:'synthetic-user',staff:{openwatt:'operator',beautifulcode:'operator'}}:null,
   schedulerCredential:'synthetic-credential',resolveCredential:()=> 'synthetic-credential',expectedOrigin:origin,
   managementReads:{authorize:request=>grants.has(grantKey(request))},
   managementWrites:{authorize:request=>{grantsSeen.push(structuredClone(request));return request.phase==='outcome'?outcomeGrant:writeGrant;}},authority,fence,now:()=>100,
   dispatch:async()=>{dispatches++;throw Error('Dispatch forbidden');},
   write:async({harness,staffId,origin:writeOrigin},command)=>{
    if(!['position_define','staff_hire','staff_set','seat_assign','project_define'].includes(command.name))throw Error('Dispatch disabled');
    commands.push({origin:writeOrigin,command:structuredClone(command)});
    const result=callTool({h:harness,staffId},command.name,command.args);
    if(holdWrites)await new Promise(resolve=>writeGates.push(resolve));
    return result;
   }});
  const actualAction=app.gateway.action.bind(app.gateway);
  app.gateway.action=(...args)=>{const prepared=actualAction(...args),hook=beforeExecute;beforeExecute=null;
    return hook?{...prepared,execute:async()=>{hook();return prepared.execute();}}:prepared;};
  // Frozen old transport is a rejection-only test input, never the application adapter.
  const oldRoot=resolve(process.env.T145_OLD_TRANSPORT_ROOT||join(here,'../../management-backend'));
  const {createCompanyTransport}=await import(pathToFileURL(join(oldRoot,'src/company-transport.ts')).href);
  oldHandle=createCompanyTransport({gateway:app.gateway,resolveCredential:()=> 'synthetic-credential',expectedOrigin:origin});
  const request=async({method,path,body,signal})=>{
   if(method==='POST')commands.push({origin:{company:path.split('/')[3]},command:structuredClone(body)});
   const mode=method==='POST'?nextAck:'normal';if(method==='POST')nextAck='normal';
   const heldRead=method==='GET'&&path===nextReadHold;if(heldRead)nextReadHold=null;
   const response=await fetch(origin+path,{method,signal,headers:{origin,'content-type':'application/json',connection:'close'},body:body===undefined?undefined:JSON.stringify(body)});
   const value=await response.json();http.push({method,path,status:response.status});
   if(!response.ok){const error=Error(value.error||'Unavailable');error.status=response.status;throw error;}
   if(heldRead)await new Promise((resolve,reject)=>readGates.push({resolve,reject}));
   if(mode==='hold')await new Promise(resolve=>ackGates.push(resolve));
   if(mode==='drop')throw Error('Simulated lost acknowledgement after actual accepted HTTP');
   return value;
  };
  const read=(company,path,signal)=>request({method:'GET',path:'/api/companies/'+company+'/management/'+path,signal});
  return {root,backend,companies,homes,commands,http,app,request,read,grant,url:origin,setFallback:handler=>{fallback=handler;},
   setWriteGrant:value=>{writeGrant=value;},setOutcomeGrant:value=>{outcomeGrant=value;},beforeExecute:fn=>{beforeExecute=fn;},useOldTransport:value=>{oldTransport=value;},grantsSeen,setActive:value=>{active=value;},setNextAck:value=>{nextAck=value;},holdWrites:value=>{holdWrites=value;},
   holdNextRead:path=>{nextReadHold=path;},releaseReads:error=>{for(const gate of readGates.splice(0))error?gate.reject(error):gate.resolve();},
   releaseWrites:()=>{for(const release of writeGates.splice(0))release();},releaseAcks:()=>{for(const release of ackGates.splice(0))release();},
   get pendingAcks(){return ackGates.length;},get dispatches(){return dispatches;},
   get pendingReads(){return readGates.length;},
   async close(){for(const release of writeGates.splice(0))release();for(const release of ackGates.splice(0))release();for(const gate of readGates.splice(0))gate.resolve();app.close();await new Promise(resolve=>{server.close(resolve);server.closeIdleConnections();});for(const h of homes.values())h.db.raw.close();store.close();rmSync(root,{recursive:true,force:true});},
  };
 }catch(error){app?.close();if(server)await new Promise(resolve=>{server.close(resolve);server.closeIdleConnections();});for(const h of homes.values())h.db.raw.close();store?.close();rmSync(root,{recursive:true,force:true});throw error;}
}
