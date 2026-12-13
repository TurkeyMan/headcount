import {createDestinationStore, destinationKey} from './message-state.js';

export function createMessagePanes({host, context, mountDestination, store = createDestinationStore(), onChange = () => {}, onOutcome = () => {}}) {
  // Startup is deferred until a trusted company is bound. Later invalidation uses setContext(null).
  if(typeof context?.id!=='string'||!context.id)throw new Error('Valid initial company context required; defer installation until a company is bound');
  const companies = new Map();
  let current = Object.freeze({...context}), epoch = 0, suspended = false, disposed = false, dragged = null;
  const doc = host.ownerDocument;
  const node = (tag, cls, text) => { const n = doc.createElement(tag); n.className = cls; if (text) n.textContent = text; return n; };
  const tabs = node('div', 'message-pane-tabs'), row = node('div', 'message-pane-row'), note = node('div', 'message-pane-notice');
  tabs.setAttribute('role', 'tablist'); tabs.setAttribute('aria-label', 'Open message panes'); note.setAttribute('role', 'status');
  host.classList.add('message-panes'); host.replaceChildren(tabs, note, row);
  const destinationType='application/x-harness-destination';
  const dragOver=e=>{if([...e.dataTransfer.types].includes(destinationType))e.preventDefault();};
  const drop=e=>{const value=e.dataTransfer?.getData(destinationType);if(!value)return;e.preventDefault();try{open(JSON.parse(value));}catch(error){note.textContent=error.message;}};
  host.addEventListener('dragover',dragOver);host.addEventListener('drop',drop);
  function group() {
    if (!current.id) throw new Error('Explicit company context required');
    if (!companies.has(current.id)) companies.set(current.id, {panes: [], active: null});
    return companies.get(current.id);
  }
  const unsubscribe = store.subscribe(outcome => { onOutcome(outcome); });
  function snapshot() {
    if(!current.id)return Object.freeze({company:null,suspended:true,active:null,panes:Object.freeze([]),outcomes:store.outcomes()});
    const g = group();
    return Object.freeze({company: current, suspended, active: g.active, panes: Object.freeze(g.panes.map(p => Object.freeze({key:p.key, destination:p.destination, weight:p.weight}))), outcomes: store.outcomes()});
  }
  function stop(p) {
    p.abort?.abort(); p.abort = null;
    p.mounted?.dispose?.(); p.mounted = null;
    p.content.replaceChildren();
  }
  function mount(p) {
    if (suspended || disposed || p.abort) return;
    const abort = p.abort = new AbortController(), activation = epoch;
    const origin = Object.freeze({companyId:current.id, companyName:current.name || current.id, destination:p.destination, key:p.key});
    const isCurrent = () => !disposed && !suspended && epoch === activation && p.abort === abort && !abort.signal.aborted;
    const reportOutcome = (status, message) => store.report(origin, status, message);
    // Write closures do not receive the read AbortSignal. They always report at the captured origin.
    const action = async fn => {
      if (!isCurrent()) throw new Error('This pane is no longer active');
      try { const result = await fn(origin); reportOutcome('success', typeof result === 'string' ? result : 'Sent'); return result; }
      catch (error) { reportOutcome(error.code === 'OUTCOME_UNKNOWN' ? 'unknown' : 'error', error.message); throw error; }
    };
    try {
      p.mounted = mountDestination({element:p.content, destination:p.destination, origin, signal:abort.signal, isCurrent, reportOutcome, action, draft:store.draft(current,p.destination)});
    } catch (error) { if (isCurrent()) p.content.textContent = error.message; }
  }
  function button(label, fn) { const b = node('button','',label); b.type='button'; b.addEventListener('click',fn); return b; }
  function render() {
    if (disposed) return;
    const focused=doc.activeElement;
    const g = group(); tabs.replaceChildren();
    for (const p of g.panes) {
      const tab = button(p.destination.label || p.destination.id, () => focus(p.key));
      tab.setAttribute('role','tab'); tab.setAttribute('aria-selected',String(p.key === g.active)); tab.setAttribute('aria-controls',p.element.id); tab.id=p.element.id+'-tab';
      tabs.append(tab);
      p.element.classList.toggle('active',p.key === g.active); p.element.style.flexGrow=String(p.weight);
      // Moving existing nodes retains composer values, listeners and focus; polling never calls render.
      if (row.children[g.panes.indexOf(p)] !== p.element) row.insertBefore(p.element,row.children[g.panes.indexOf(p)] || null);
      mount(p);
    }
    for (const child of [...row.children]) if (!g.panes.some(p=>p.element===child)) child.remove();
    if(focused?.isConnected&&doc.activeElement!==focused)focused.focus();
    onChange(snapshot());
  }
  let counter = 0;
  function open(destination) {
    if (disposed) throw new Error('Pane controller disposed');
    if(!current.id)throw new Error('Select a company before opening a pane');
    const key = destinationKey(current,destination), g = group();
    if (g.panes.some(p=>p.key===key)) { focus(key); return key; }
    if (g.panes.length >= 4) { note.textContent='Four panes are open. Close a pane to open another; drafts are retained.'; return null; }
    note.textContent='';
    const d = Object.freeze({...destination}), element=node('section','message-pane'), content=node('div','message-pane-content');
    element.id='message-pane-'+(++counter); element.setAttribute('role','tabpanel'); element.setAttribute('aria-labelledby',element.id+'-tab');
    const p={key,destination:d,element,content,weight:1,mounted:null,abort:null};
    const header=node('div','message-pane-header'), title=node('span','message-pane-title',d.label || d.id);
    title.draggable=true; title.title='Drag to arrange this pane';
    title.addEventListener('dragstart',e=>{dragged=key; e.dataTransfer?.setData('text/plain',key);});
    title.addEventListener('dragend',()=>{dragged=null;});
    header.addEventListener('dragover',e=>{if(dragged) e.preventDefault();});
    header.addEventListener('drop',e=>{if(dragged) {e.preventDefault();move(dragged,group().panes.findIndex(x=>x.key===key));dragged=null;}});
    header.append(title,button('Focus',()=>focus(key)),button('Move left',()=>move(key,group().panes.indexOf(p)-1)),button('Move right',()=>move(key,group().panes.indexOf(p)+1)),button('Close',()=>close(key)));
    const size=node('input','message-pane-size'); size.type='range'; size.min='1'; size.max='4'; size.step='0.25'; size.value='1'; size.setAttribute('aria-label','Width of '+(d.label||d.id));
    size.addEventListener('input',()=>resize(key,Number(size.value)));
    element.addEventListener('focusin',()=>{if(group().active!==key) {group().active=key;render();}});
    element.append(header,size,content);g.panes.push(p);g.active=key;render(); return key;
  }
  function focus(key) {const g=group(),p=g.panes.find(p=>p.key===key);if(!p)return false;g.active=key;render();p.element.scrollIntoView?.({block:'nearest',inline:'nearest'});p.mounted?.focus?.();return true;}
  function close(key) {const g=group(),i=g.panes.findIndex(p=>p.key===key);if(i<0)return;const [p]=g.panes.splice(i,1);stop(p);p.element.remove();if(g.active===key)g.active=g.panes[Math.min(i,g.panes.length-1)]?.key || null;note.textContent='';render();tabs.querySelector('[aria-selected="true"]')?.focus();}
  function move(key,index) {const g=group(),i=g.panes.findIndex(p=>p.key===key);if(i<0)return;const [p]=g.panes.splice(i,1);g.panes.splice(Math.max(0,Math.min(g.panes.length,index)),0,p);render();}
  function resize(key,weight) {const p=group().panes.find(p=>p.key===key);if(p&&Number.isFinite(weight)){p.weight=Math.max(1,Math.min(4,weight));p.element.querySelector('input[type=range]').value=String(p.weight);render();}}
  function suspend() {if(disposed)return;suspended=true;epoch++;if(current.id)for(const p of group().panes)stop(p);host.hidden=true;onChange(snapshot());}
  function resume() {if(disposed||!current.id)return;suspended=false;host.hidden=false;render();}
  function setContext(next) {if(disposed)return;epoch++;if(current.id)for(const p of group().panes)stop(p);current=Object.freeze({...next});row.replaceChildren();tabs.replaceChildren();note.textContent='';if(!current.id){host.hidden=true;onChange(snapshot());return;}host.hidden=suspended;render();}
  function dispose() {if(disposed)return;epoch++;for(const g of companies.values())for(const p of g.panes)stop(p);disposed=true;unsubscribe();host.removeEventListener('dragover',dragOver);host.removeEventListener('drop',drop);host.replaceChildren();}
  render();
  return {open,focus,close,move,resize,setContext,suspend,resume,dispose,snapshot};
}
