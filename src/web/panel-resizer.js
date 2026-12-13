/** A presentation-only splitter; values contain dimensions, never destination data. */
export function mountPanelResizer({handle,container,orientation='vertical',bounds,read,write,onCommit=()=>{}}) {
  const horizontal=orientation==='horizontal',coordinate=e=>horizontal?e.clientY:e.clientX;
  let disposed=false,enabled=true,drag=null;
  handle.setAttribute('role','separator');handle.setAttribute('aria-orientation',orientation);handle.tabIndex=0;
  function limits(){const {min,max}=bounds();return {min:Math.max(0,min),max:Math.max(min,max)};}
  function apply(value,commit=false){
    if(disposed||!enabled)return;
    const {min,max}=limits(),next=Math.max(min,Math.min(max,value));
    write(next);handle.setAttribute('aria-valuemin',String(Math.round(min)));handle.setAttribute('aria-valuemax',String(Math.round(max)));
    handle.setAttribute('aria-valuenow',String(Math.round(next)));handle.setAttribute('aria-valuetext',`${Math.round(next)} pixels`);
    if(commit)onCommit(next);
  }
  function stop(e){
    if(!drag||e&&e.pointerId!==drag.id)return;
    const id=drag.id;drag=null;handle.classList.remove('resizing');
    if(handle.hasPointerCapture?.(id))handle.releasePointerCapture(id);
    if(!disposed&&enabled)onCommit(read());
  }
  const down=e=>{if(!enabled||e.button!==0||drag)return;e.preventDefault();handle.focus({preventScroll:true});drag={id:e.pointerId,start:coordinate(e),value:read()};handle.setPointerCapture(e.pointerId);handle.classList.add('resizing');};
  const move=e=>{if(drag&&e.pointerId===drag.id)apply(drag.value+coordinate(e)-drag.start);};
  const key=e=>{
    if(!enabled||e.altKey||e.ctrlKey||e.metaKey)return;
    const less=horizontal?'ArrowUp':'ArrowLeft',more=horizontal?'ArrowDown':'ArrowRight',step=e.shiftKey?48:16;
    if(![less,more,'Home','End'].includes(e.key))return;
    e.preventDefault();const {min,max}=limits();apply(e.key==='Home'?min:e.key==='End'?max:read()+(e.key===less?-step:step),true);
  };
  const refresh=()=>apply(read());
  for(const [name,fn] of [['pointerdown',down],['pointermove',move],['pointerup',stop],['pointercancel',stop],['lostpointercapture',stop],['keydown',key]])handle.addEventListener(name,fn);
  const observer=typeof ResizeObserver==='function'?new ResizeObserver(refresh):null;observer?.observe(container);
  globalThis.addEventListener?.('resize',refresh);
  refresh();
  return {refresh,setEnabled(value){value=Boolean(value);if(value===enabled)return;stop();enabled=value;handle.hidden=!enabled;handle.tabIndex=enabled?0:-1;if(enabled)refresh();},dispose(){stop();disposed=true;observer?.disconnect();globalThis.removeEventListener?.('resize',refresh);for(const [name,fn] of [['pointerdown',down],['pointermove',move],['pointerup',stop],['pointercancel',stop],['lostpointercapture',stop],['keydown',key]])handle.removeEventListener(name,fn);}};
}
