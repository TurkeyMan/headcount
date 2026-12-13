// Explicit caller composition only. UI IDs never establish server authority.
import {createCompanyContext} from './company-context.js';
import {mountCompanySelector} from './company-selector.js';
import {createCompanyMessageState,createCompanyMessageHttpTransport,createCompanyToolHttpTransport} from './company-message-transport.js';

const copy=value=>structuredClone(value);
const management=new Set(['position_define','staff_hire','staff_set','seat_assign','project_define']);

/** One adapter-module instance/state across message and management wrappers.
 * read is an explicitly granted projection callback returning {company,value};
 * this module creates no management read endpoint or credential fallback.
 */
export function createCompanyBinding({companies,request,read,readPaths,onContext,onOutcome,
  state=createCompanyMessageState(),selectorHost,transports,onOperationState=()=>{}}) {
  if(!Array.isArray(companies)||typeof request!=='function'||typeof read!=='function'||
    !Array.isArray(readPaths)||typeof onContext!=='function'||typeof onOutcome!=='function')
    throw Error('Explicit registry, trusted adapters and app-owned callbacks required');
  const allowed=new Set(readPaths),outcomes=[];
  if(transports&&transports.state!==state)throw Error('Transport state must be application-owned and shared');
  const tools=transports?.tools||createCompanyToolHttpTransport({state,request});
  const messages=transports?.messages||createCompanyMessageHttpTransport({state,request});
  const operationChanged=()=>{try{onOperationState();}catch{}};
  let activation=0,disposed=false,selection=null,lastNotified=-1,selector;
  const context=createCompanyContext(companies,{
    read:(id,path,signal)=>read(id,path,signal),
    write:()=>{throw Error('Use an origin-bound management scope');},
    // No event source is implied by the current transport contract.
    subscribe:()=>()=>{},
  });
  const select=context.select.bind(context);
  context.select=id=>{if(disposed)throw Error('Company binding disposed');activation++;return select(id);};
  const current=origin=>!disposed&&selection?.id===origin.companyId&&origin.activationEpoch===activation;
  const stop=context.observe(snapshot=>{
    selection=snapshot?.company||null;
    if(lastNotified===activation)return;
    lastNotified=activation;
    onContext(selection?Object.freeze({...selection,activationEpoch:activation}):null);
    // The shell invalidation transaction clears old company presentation.
    // Reattach the same selector after that transaction, without remount/focus.
    if(selector&&selectorHost)selectorHost.append(selector);
  });
  let unmount;
  if(selectorHost) {
    selector=selectorHost.ownerDocument.createElement('div');
    selectorHost.append(selector);unmount=mountCompanySelector(selector,context,()=>{});
  }
  function scope(destination,{successMessage,failureMessage}={}) {
    if(disposed||!selection)throw Error('No company selected');
    const company=selection,epoch=activation;
    const origin=Object.freeze({companyId:company.id,companyName:company.name,
      activationEpoch:epoch,destination:copy(destination),key:JSON.stringify([company.id,destination.kind,destination.id])});
    const assertCurrent=()=>{if(!current(origin))throw Error('Obsolete company action');};
    return {origin,
      async read(path,signal) {
        assertCurrent();if(!allowed.has(path))throw Error('Unapproved management projection');
        const reply=await read(company.id,path,signal);
        assertCurrent();if(signal?.aborted)throw new DOMException('Read aborted','AbortError');
        if(reply?.company!==company.id)throw Error('Projection company mismatch');
        return copy(reply.value);
      },
      async tool(name,args,precondition) {
        assertCurrent();if(!management.has(name))throw Error('Dispatch or unsupported management action disabled');
        let value,failure;
        try {const pending=tools.write(origin,name,copy(args||{}),precondition===undefined?undefined:copy(precondition));operationChanged();value=await pending;}
        catch(error){failure=error;}
        finally{operationChanged();}
        const outcome={origin:copy(origin),action:name,status:failure?(failure.code==='OUTCOME_UNKNOWN'?'unknown':'error'):'success',
          message:company.name+' · '+name+' · '+(failure?(failure.code==='OUTCOME_UNKNOWN'?failure.message:failureMessage||failure.message):successMessage|| (typeof value==='string'?value:'Saved')),code:failure?.code};
        outcomes.push(outcome);
        // Accepted writes keep their origin outcome after selection/disposal.
        // Callback failure cannot erase the retained result or trigger replay.
        try{onOutcome(copy(outcome));}catch{}
        if(failure){
          if(failureMessage&&failure.code!=='OUTCOME_UNKNOWN'){const error=Error(failureMessage);error.code=failure.code;throw error;}
          throw failure;
        }
        if(!current(origin)){const error=Error('Obsolete company action');error.code='ORIGIN_WRITE_COMPLETED';throw error;}
        return value;
      },
    };
  }
  return {context,state,messages,tools,scope,isCurrent:current,
    attachSelector(){if(!disposed&&selector&&selectorHost)selectorHost.append(selector);},
    outcomes:()=>copy(outcomes),
    dispose(){if(disposed)return;disposed=true;activation++;selection=null;
      stop();unmount?.();selector?.remove();context.dispose();onContext(null);},
  };
}
