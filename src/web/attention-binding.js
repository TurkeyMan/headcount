// App-owned counts and view-owned detail share reads, but have independent lifetimes.
import {createAttention, mountAttention} from './attention.js';
export function createAttentionBinding({host,context,adapter,answerConnectorApproval,onCounts=()=>{},onOutcome=()=>{},openOrigin=()=>{},isCurrent=()=>false,pollMs=3000,createView=mountAttention,schedule=setInterval,unschedule=clearInterval}) {
  let current=Object.freeze({...context}),lease=null,timer=null,disposed=false;
  const key=origin=>JSON.stringify([origin.id,origin.activationEpoch]);
  function invalidateRead(){lease?.abort.abort();lease=null;}
  // The upstream read belongs to the app. A hidden view cancels its subscriber,
  // while count work continues; the author controllers suppress stale subscribers.
  const shared={
    read(origin){
      if(!lease || lease.key!==key(origin)) {
        const entry={key:key(origin),abort:new AbortController(),settled:false};
        entry.promise=Promise.resolve().then(()=>adapter.read(origin,entry.abort.signal)).finally(()=>{entry.settled=true;});
        lease=entry;
      }
      return lease.promise;
    },
    async markAllRead(origin,scope){
      try{return await adapter.markAllRead(origin,scope);}
      finally{if(lease?.key===key(origin))invalidateRead();}
    }
  };
  const counts=createAttention({context:current,adapter:shared,onCounts});counts.suspend();
  function refreshCounts(){if(lease?.settled)invalidateRead();return counts.refresh();}
  function suspendCounts(){if(timer!==null){unschedule(timer);timer=null;}counts.suspend();}
  const view=createView({host,context:current,adapter:shared,answerConnectorApproval,pollMs,onCounts:()=>{},
    openOrigin:event=>{if(!disposed&&isCurrent(event.context))openOrigin(event);},
    onOutcome:outcome=>{try{onOutcome(outcome);}finally{if(!disposed)void refreshCounts();}}
  });
  view.suspend();
  return {...view,
    setContext(next){
      suspendCounts();view.suspend();invalidateRead();current=Object.freeze({...next});
      counts.setContext(current);return view.setContext(current);
    },
    resumeCounts(){
      if(disposed||!current.id)return;
      if(timer===null)timer=schedule(()=>{void refreshCounts();},pollMs);
      return counts.resume();
    },
    refreshCounts,suspendCounts,countsSnapshot:counts.snapshot,
    dispose(){if(disposed)return;disposed=true;suspendCounts();invalidateRead();counts.dispose();view.dispose();}
  };
}
