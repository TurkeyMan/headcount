// Small DOM model only: no native browser/layout/input claims.
class Node {
  constructor(doc,tag) {this.ownerDocument=doc;this.tagName=tag.toUpperCase();this.children=[];this.parentElement=null;this.style={};this.attrs={};this.listeners=new Map();this.className='';this.hidden=false;this.value='';this._text='';this.scrollTop=0;this.scrollHeight=0;this.clientHeight=0;}
  get isConnected(){return this===this.ownerDocument.body||Boolean(this.parentElement?.isConnected);}
  get textContent(){return this._text+this.children.map(n=>n.textContent).join('');}
  set textContent(value){this.replaceChildren();this._text=String(value??'');}
  get classList(){return {add:(name)=>{this.className=[...new Set(this.className.split(' ').filter(Boolean).concat(name))].join(' ');},toggle:(name,on)=>{const set=new Set(this.className.split(' ').filter(Boolean));if(on)set.add(name);else set.delete(name);this.className=[...set].join(' ');}};}
  setAttribute(name,value){this.attrs[name]=String(value);}
  getAttribute(name){return this.attrs[name]??null;}
  append(...nodes){for(const n of nodes){n.remove();n.parentElement=this;this.children.push(n);}}
  replaceChildren(...nodes){for(const n of this.children)n.parentElement=null;this.children=[];this._text='';this.append(...nodes);}
  insertBefore(node,before){node.remove();node.parentElement=this;const i=this.children.indexOf(before);this.children.splice(i<0?this.children.length:i,0,node);}
  remove(){if(this.parentElement){const i=this.parentElement.children.indexOf(this);if(i>=0)this.parentElement.children.splice(i,1);this.parentElement=null;}}
  matches(selector){const match=/^([a-z]+)?(?:\[([^=]+)=["']?([^"'\]]+)["']?\])?$/.exec(selector);return Boolean(match&&(!match[1]||this.tagName===match[1].toUpperCase())&&(!match[2]||String(this[match[2]]??this.attrs[match[2]])===match[3]));}
  querySelectorAll(selector){return this.children.flatMap(n=>[...(n.matches(selector)?[n]:[]),...n.querySelectorAll(selector)]);}
  querySelector(selector){return this.querySelectorAll(selector)[0]||null;}
  addEventListener(type,fn,options={}){if(options.signal?.aborted)return;if(!this.listeners.has(type))this.listeners.set(type,new Set());this.listeners.get(type).add(fn);options.signal?.addEventListener('abort',()=>this.removeEventListener(type,fn),{once:true});}
  removeEventListener(type,fn){this.listeners.get(type)?.delete(fn);}
  dispatchEvent(event){event.target??=this;for(const fn of this.listeners.get(event.type)||[])fn(event);if(event.bubbles)this.parentElement?.dispatchEvent(event);}
  focus(){this.ownerDocument.activeElement=this;this.dispatchEvent({type:'focusin',bubbles:true});}
}
export function documentModel(){const doc={createElement(tag){return new Node(doc,tag);},activeElement:null};doc.body=doc.createElement('body');doc.activeElement=doc.body;return doc;}
