import assert from 'node:assert/strict';
import {mountPanelResizer} from '../src/web/panel-resizer.js';
class Handle {
  attrs={};listeners=new Map();hidden=false;captured=null;classList={add(){},remove(){}};
  setAttribute(k,v){this.attrs[k]=v;}addEventListener(k,fn){this.listeners.set(k,fn);}removeEventListener(k){this.listeners.delete(k);}
  focus(){this.focused=true;}setPointerCapture(id){this.captured=id;}hasPointerCapture(id){return this.captured===id;}releasePointerCapture(){this.captured=null;}
  event(type,data={}){let prevented=false;this.listeners.get(type)?.({button:0,pointerId:1,clientX:100,clientY:100,preventDefault(){prevented=true;},...data});return prevented;}
}
let observed,disconnected=0;globalThis.ResizeObserver=class{constructor(fn){observed=fn;}observe(){}disconnect(){disconnected++;}};
for(const orientation of ['vertical','horizontal']){
 const handle=new Handle();let value=300,max=500,commits=0;const horizontal=orientation==='horizontal';
 const resizer=mountPanelResizer({handle,container:{},orientation,bounds:()=>({min:120,max}),read:()=>value,write:v=>value=v,onCommit:()=>commits++});
 assert.equal(handle.attrs['aria-orientation'],orientation);assert.equal(handle.tabIndex,0);
 handle.event('pointerdown');assert.equal(handle.captured,1);assert.equal(handle.focused,true);
 handle.event('pointermove',{[horizontal?'clientY':'clientX']:9999});assert.equal(value,500);
 resizer.setEnabled(true);handle.event('pointermove',{[horizontal?'clientY':'clientX']:0});assert.equal(value,200,'poll no-op does not stop drag');
 handle.event('pointerup');assert.equal(handle.captured,null);assert.equal(commits,1);
 assert.ok(handle.event('keydown',{key:'Home'}));assert.equal(value,120);
 handle.event('keydown',{key:horizontal?'ArrowDown':'ArrowRight'});assert.equal(value,136);
 handle.event('keydown',{key:'End'});assert.equal(value,500);
 max=220;observed();assert.equal(value,220);assert.equal(handle.attrs['aria-valuemax'],'220');
 handle.event('pointerdown');resizer.setEnabled(false);assert.equal(handle.captured,null);assert.equal(handle.hidden,true);
 handle.event('keydown',{key:'Home'});assert.equal(value,220);resizer.setEnabled(true);assert.equal(handle.hidden,false);
 resizer.dispose();assert.equal(handle.listeners.size,0);
}
assert.equal(disconnected,2);console.log('PASS pointer capture/clamps/cancel, poll continuity, keyboard/Home/End, container resize, disabled/disposal for both axes');
