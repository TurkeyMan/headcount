// Read-only UI projection of the application's ONE shared transport ledger.
// No transport state, dispatch capability, chat draft or current-company lookup.
const commands = new Set(['position_define','staff_hire','staff_set','seat_assign','project_define']);
const states = new Set(['pending','unknown','succeeded','failed']);
const copy = value => structuredClone(value);
const identity = observation => JSON.stringify([observation.origin,observation.operation,observation.command]);
const recoveryId = observation => JSON.stringify([observation.origin.companyId,observation.origin.key,observation.operation]);

export function createManagementRecoverySource({observations,reconcile}) {
  if(typeof observations!=='function'||typeof reconcile!=='function')throw Error('Explicit shared-ledger observation and reconciliation callbacks required');
  const records=new Map(),history=[],outcomeListeners=new Set(),stateListeners=new Set();
  const notify=()=>{for(const listener of stateListeners){try{listener();}catch{}}};
  function report(record,status,message) {
    const value={recoveryId:record.id,origin:copy(record.origin),status,message:record.commandName+' - '+message,at:Date.now()};
    history.push(value);
    for(const listener of outcomeListeners){try{listener(copy(value));}catch{}}
  }
  function apply(record,observation) {
    const next=observation.state;
    if(!states.has(next))throw Error('Invalid recorded outcome state');
    record.reconcilable=Boolean(observation.serverOrigin);
    record.message=next==='pending'?'Action pending. Do not resend.':next==='unknown'?
      (record.reconcilable?'Outcome unknown. Check without resending.':'Acknowledgement unavailable. Check recorded status only; do not resend.'):
      next==='failed'?'Action rejected':'Action confirmed';
    if(record.state!==next) {
      record.state=next;
      report(record,next==='succeeded'?'success':next==='failed'?'error':next,record.message);
    }
  }
  function refresh() {
    for(const observation of observations()) {
      if(!commands.has(observation.command?.name))continue;
      const origin=observation.origin;
      if(!origin?.companyId||!origin.key||!origin.destination||!Number.isSafeInteger(observation.operation)||observation.operation<1)throw Error('Complete management operation required');
      const id=recoveryId(observation),fingerprint=identity(observation);
      let record=records.get(id);
      if(!record) {
        record={id,origin:copy(origin),operation:observation.operation,commandName:observation.command.name,fingerprint,state:null,reconcilable:false,message:'',promise:null};
        records.set(id,record);
      }
      if(record.fingerprint!==fingerprint) {
        record.message='Recorded operation changed; do not resend.';
        continue;
      }
      apply(record,observation);
    }
    notify();
  }
  function matching(record) {
    const matches=observations().filter(value=>value.origin?.companyId===record.origin.companyId&&value.origin?.key===record.origin.key);
    const latest=matches[0];
    if(matches.length!==1||identity(latest)!==record.fingerprint)throw Error('Matching operation unavailable or replaced; do not resend');
    return latest;
  }
  function check(id) {
    const record=records.get(id);
    if(!record)return Promise.reject(Error('Unknown management recovery'));
    if(record.promise)return record.promise;
    record.promise=Promise.resolve().then(async()=>{
      try {
        // Synchronous full-identity check immediately before reconcile. V473
        // captures this same record before its first await; never yield here.
        let observation=matching(record);
        if(observation.state==='unknown'&&observation.serverOrigin) {
          try {await reconcile(copy(record.origin));}
          catch(error) {if(error.code!=='TOOL_REJECTED')throw error;}
          // A later operation at this key must never receive the old result.
          observation=matching(record);
        }
        apply(record,observation);
        if(!['succeeded','failed'].includes(record.state))throw Error(record.message);
        return record.state;
      } catch(error) {record.message=error.message;throw error;}
      finally {record.promise=null;refresh();}
    });
    notify();
    return record.promise;
  }
  return {
    refresh,check,
    outcomes:()=>copy(history),
    subscribe(fn){outcomeListeners.add(fn);return()=>outcomeListeners.delete(fn);},
    uncertainties:()=>[...records.values()].filter(record=>!['succeeded','failed'].includes(record.state)).map(record=>({
      recoveryId:record.id,origin:copy(record.origin),operation:record.operation,commandName:record.commandName,
      state:record.state,reconcilable:record.reconcilable,checking:Boolean(record.promise),message:record.message,
    })),
    subscribeState(fn){stateListeners.add(fn);return()=>stateListeners.delete(fn);},
  };
}
