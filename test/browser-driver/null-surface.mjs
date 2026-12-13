// Browser-neutral observation helpers; driver-only, no product or fixture mutation.
export function captureNullSurface(document,retainedMain) {
  const view=document.querySelector('#view-host'),neutral=view?.firstElementChild,pane=document.querySelector('#message-pane-host');
  return {
    viewPresent:Boolean(view),viewVisible:Boolean(view&&!view.hidden),children:view?.childElementCount??null,viewText:view?.textContent??null,
    neutralNode:Boolean(neutral&&neutral.tagName==='P'&&neutral.classList.contains('empty')&&neutral.getAttribute('tabindex')==='-1'&&neutral.textContent==='No company selected'),
    neutralFocused:Boolean(neutral&&neutral.isConnected&&document.activeElement===neutral),
    mainAbsent:document.querySelector('#main')===null,
    retainedMainEmpty:retainedMain?retainedMain.childElementCount===0&&retainedMain.textContent===''&&!retainedMain.isConnected:null,
    paneHidden:Boolean(pane&&pane.hidden),
    project:document.querySelector('#project-slot')?.textContent??null,
    identity:document.querySelector('.client-identity')?.textContent??null,
    title:document.querySelector('.client-title')?.textContent??null,
    sidebarEmpty:document.querySelector('#context-sidebar')?.childElementCount===0&&document.querySelector('#context-sidebar')?.textContent==='',
    openDialogs:[...document.querySelectorAll('dialog')].filter(n=>n.open).length,
  };
}
export function nullSurfaceValid(value,requireRetainedMain=false) {
  return Boolean(value&&value.viewPresent&&value.viewVisible&&value.children===1&&value.viewText==='No company selected'&&value.neutralNode&&value.neutralFocused&&value.mainAbsent&&
    (!requireRetainedMain||value.retainedMainEmpty===true)&&value.paneHidden&&value.project===''&&value.identity===''&&
    value.title==='Select company'&&value.sidebarEmpty&&value.openDialogs===0);
}
