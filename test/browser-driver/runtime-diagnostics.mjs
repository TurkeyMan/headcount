// Synchronous durable exception journal: no CDP requests, navigation or retry here.
import {openSync,writeSync,fsyncSync,closeSync} from 'node:fs';
export function createRuntimeDiagnostics({file,context=()=>({}),now=()=>new Date().toISOString(),append}) {
  const exceptions=[],failures=[],evaluations=[],contexts=new Map(),history=[],commands=new Map();
  let serial=0,generation=0,lastCommand=null,navigation=null;
  const clone=value=>value===undefined?null:structuredClone(value);
  const sink=append||((line)=>{const fd=openSync(file,'a');try{writeSync(fd,line+'\n');fsyncSync(fd);}finally{closeSync(fd);}});
  function persist(kind,value){
    const record={sequence:++serial,kind,receivedAt:now(),...clone(value)};
    try{sink(JSON.stringify(record));}catch(error){failures.push({at:now(),kind:'journal-write-failed',message:String(error.stack||error)});}
    return record;
  }
  function state(){return {...clone(context()),generation,navigation:clone(navigation),lastCommand:clone(lastCommand),pendingCommands:[...commands.values()].map(clone)};}
  function exception(details,params,kind){
    const c=contexts.get(details.executionContextId);
    const candidates=history.filter(value=>value.id===details.executionContextId);
    const record={...state(),text:details.text??null,description:details.exception?.description??null,
      url:details.url||details.stackTrace?.callFrames?.[0]?.url||null,lineNumber:details.lineNumber??null,columnNumber:details.columnNumber??null,
      sourcePosition:{reportedUrl:details.url??null,lineNumber:details.lineNumber??null,columnNumber:details.columnNumber??null,base:'zero-based CDP',topFrame:clone(details.stackTrace?.callFrames?.[0])},
      stackTrace:clone(details.stackTrace),executionContextId:details.executionContextId??null,executionContext:clone(c),executionContextCandidates:clone(candidates),executionContextAssociation:candidates.length>1?'ambiguous-reused-id':c?(c.active?'live':'last-known-inactive'):'unavailable',
      cdpTimestamp:params?.timestamp??null,exceptionId:details.exceptionId??null,raw:clone(params??{exceptionDetails:details})};
    const saved=persist(kind,record);(kind==='runtime-exception'?exceptions:evaluations).push(saved);return saved;
  }
  return {
    get exceptions(){return clone(exceptions);},get failures(){return clone(failures);},
    assertHealthy(){if(failures.length)throw Error('Runtime diagnostics persistence/transport failed: '+failures[0].message);},
    phase(value){persist('phase',{...state(),stablePhase:clone(value)});},
    beginCommand(id,method,params){this.assertHealthy();lastCommand={id,method,params:clone(params),startedAt:now(),...clone(context())};commands.set(id,lastCommand);},
    endCommand(id){commands.delete(id);},
    evaluationException(details){return exception(details,null,'evaluation-exception');},
    protocolFailure(error,extra={}){const f={at:now(),kind:'protocol-failed',message:String(error.stack||error),...clone(extra)};failures.push(f);persist('protocol-failed',{...state(),failure:f});},
    lifecycle(kind,extra={}){persist(kind,{...state(),...clone(extra)});},
    observe(message){
      try{
        const p=message.params||{};
        if(message.method==='Runtime.executionContextCreated'){
          const c={...clone(p.context),generation,createdAt:now(),observedAtCreation:clone(context()),active:true};contexts.set(c.id,c);history.push(c);persist('context-created',{...state(),context:c});
        }else if(message.method==='Runtime.executionContextDestroyed'){
          const c=contexts.get(p.executionContextId);if(c){c.active=false;c.destroyedAt=now();}persist('context-destroyed',{...state(),raw:p});
        }else if(message.method==='Runtime.executionContextsCleared'){
          for(const c of contexts.values()){c.active=false;c.clearedAt=now();}generation++;persist('contexts-cleared',state());
        }else if(message.method==='Page.frameNavigated'){
          navigation={...clone(p.frame),receivedAt:now()};persist('frame-navigated',state());
        }else if(message.method==='Runtime.exceptionThrown')exception(p.exceptionDetails||{},p,'runtime-exception');
        else if(message.method==='Runtime.exceptionRevoked')persist('exception-revoked',{...state(),raw:p}); // Never erase an observed exception.
      }catch(error){this.protocolFailure(error,{event:clone(message)});}
    },
    attach(report){report.runtimeExceptions=clone(exceptions);report.evaluationExceptions=clone(evaluations);report.diagnosticFailures=clone(failures);report.executionContexts=clone(history);report.diagnosticSequence=serial;
      if((exceptions.length||failures.length)&&!report.error)report.error=exceptions.length?'Runtime exceptions observed (including navigation/teardown)':'Runtime diagnostics failed';return report;},
  };
}
