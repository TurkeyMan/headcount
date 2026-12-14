import {createMessagePanes} from './message-panes.js';
import {createMessageRenderer} from './message-renderer.js';

/** Single-home compatibility adapter. It cannot route requests to another company.
 * writeTool also receives the captured origin, so the caller can record the pane's own recovery destination. */
export function createHomeMessageTransport({homeCompanyId,readApi,writeTool}) {
  if(typeof homeCompanyId!=='string'||!homeCompanyId)throw new Error('Explicit current-home identity required');
  const check=origin=>{if(origin.companyId!==homeCompanyId)throw new Error('Destination belongs to another home');};
  return {
    read(origin,path,signal){check(origin);return readApi(path,signal);},
    write(origin,name,args){check(origin);return writeTool(name,structuredClone(args),Object.freeze(structuredClone(origin)));},
  };
}

/**
 * Bootstrap injection seam. Initial company must be a valid explicitly bound {id,name};
 * defer installation while identity is unavailable. Validation precedes any DOM mount.
 * The caller owns routes, legacy/detail surfaces and the shared draft/outcome store.
 * setContext(null) only invalidates message panes; it does not select a shell route.
 * For unavailable context, one synchronous caller transaction (no await) suspends
 * other view readers, calls setContext(null), hides viewHost, clears shell/sidebar,
 * header/project labels and old legacy/detail DOM, and replaces it with a neutral
 * surface. Invalidate/close company dialogs and delayed focus-return handlers before
 * setVisible(false) exposes that surface; only then move focus to the neutral view.
 * Never unhide old details. Preserve origin-owned drafts and accepted-write outcomes.
 * On explicit valid activation, install/set contexts and let the chosen route select
 * visibility. This is the approved C298 contract; historical T100 composition must
 * be adapted and reverified against it rather than treated as proof of this sequence.
 */
export function installMessageWorkspace({shell,company,store,transport,me,renderMessage,renderSessionInfo,detailHref,dismissJournal,onChange,pollMs}) {
  if(!store)throw new Error('An external destination store is required');
  let current=Object.freeze({...company});
  const controller=createMessagePanes({host:shell.paneHost,context:current,store,onChange,mountDestination:createMessageRenderer({...transport,reconcile:origin=>store.reconcile(origin,transport),me,renderMessage,renderSessionInfo,detailHref,dismissJournal,pollMs})});
  const show=visible=>{visible=visible&&Boolean(current.id);shell.viewHost.hidden=visible;if(visible)controller.resume();else controller.suspend();};
  show(false);
  return {
    controller,
    reconcile:origin=>store.reconcile(origin,transport),
    openDestination(destination,origin) {
      if(!current.id)return false;
      if(origin&&(origin.companyId||origin.company?.id)!==current.id)return false;
      show(true);return controller.open(destination);
    },
    setVisible:show,
    setContext(next) {current=Object.freeze({...next});controller.setContext(current);},
    dispose(){controller.dispose();},
  };
}

/** App-owned outcome channel: intentionally independent of controller/workspace disposal. */
export function mountMessageOutcomes({host,store,reconcile,recoverySources=[]}) {
  host.setAttribute('role','log');host.setAttribute('aria-label',recoverySources.length?'Action outcomes':'Message send outcomes');host.setAttribute('aria-live','polite');
  const feeds=recoverySources.map((source,index)=>({source,prefix:'source:'+index,check:item=>source.check(item.recoveryId)}));
  if(store)feeds.unshift({source:store,prefix:'messages',check:reconcile?item=>reconcile(item.origin):null});
  const resultRows=new Map(),subscriptions=[];
  const keyOf=(prefix,item)=>prefix+':'+(item.recoveryId||JSON.stringify([item.origin.companyId,item.origin.key]));
  host.replaceChildren();
  for(const {source,prefix,check} of feeds) {
    function append(outcome) {
      const row=host.ownerDocument.createElement('div');row.className='message-outcome '+outcome.status;
      row.textContent=outcome.origin.companyName+' - '+(outcome.origin.destination.label||outcome.origin.destination.id)+' - '+outcome.message;
      row.tabIndex=-1;resultRows.set(keyOf(prefix,outcome),row);host.append(row);
    }
    for(const outcome of source.outcomes())append(outcome);
    const recoveryHost=host.ownerDocument.createElement('div');host.append(recoveryHost);
    const controls=new Map();
    function recoveryChanged() {
      const active=new Set();
      for(const item of source.uncertainties?.()||[]) {
        const key=keyOf(prefix,item);active.add(key);
        let row=controls.get(key);
        if(!row) {
          row=host.ownerDocument.createElement('div');
          const label=host.ownerDocument.createElement('span'),button=host.ownerDocument.createElement('button');
          button.type='button';button.textContent='Check outcome';
          button.addEventListener('click',async()=>{button.disabled=true;try{await check(item);}catch{}finally{recoveryChanged();}});
          row.append(label,button);row.recoveryLabel=label;row.checkButton=button;controls.set(key,row);recoveryHost.append(row);
        }
        row.recoveryLabel.textContent=item.origin.companyName+' - '+(item.origin.destination.label||item.origin.destination.id)+
          (item.commandName?' - '+item.commandName:'')+' - '+(item.message||(item.reconcilable?'Outcome unknown. Do not resend.':'Acknowledgement unavailable. Check recorded status only; do not resend.'))+' ';
        row.checkButton.disabled=!check||item.checking;
        row.checkButton.title=item.reconcilable?'Check the originating operation without resending':'Refresh recorded status; a server check requires acknowledgement';
      }
      for(const [key,row] of controls)if(!active.has(key)){const focused=host.ownerDocument.activeElement===row.checkButton;row.remove();controls.delete(key);if(focused)resultRows.get(key)?.focus();}
    }
    recoveryChanged();
    subscriptions.push(source.subscribe(append));
    const offState=source.subscribeState?.(recoveryChanged);if(offState)subscriptions.push(offState);
  }
  return {dispose(){for(const unsubscribe of subscriptions)unsubscribe();}};
}
