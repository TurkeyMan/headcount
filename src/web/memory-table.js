// Side-context memory tables: one row per memory (key, summary, size). A row expands to its Markdown body, read on demand.
// Editable tables add, edit and delete memories through context_set / context_delete; read-only tables only expand.
// Bodies render through the page's DOM-only Markdown renderer (md); nothing here assigns HTML.
export function mountMemoryTable({host, title, scope, read, write, md, editable = false, intro = '', empty = 'No memories yet.', isCurrent = () => true, rows: initial}) {
  if(!host||typeof scope!=='string'||typeof read!=='function'||typeof md!=='function')throw Error('Memory table host, scope, read and renderer required');
  const doc=host.ownerDocument;
  const node=(tag,attrs={},...kids)=>{const n=doc.createElement(tag);for(const[k,v]of Object.entries(attrs))if(v!=null&&v!==false)n.setAttribute(k,v===true?'':v);for(const k of kids.flat())if(k!=null&&k!==false)n.append(k.nodeType?k:doc.createTextNode(String(k)));return n;};
  const button=(label,action,onclick,cls='')=>{const b=node('button',{type:'button','data-action':action,class:cls||null},label);b.addEventListener('click',onclick);return b;};
  const size=n=>n<1000?`${n} chars`:`${(n/1024).toFixed(1)} KB`;
  const root=node('section',{class:'memory-table','data-memory-scope':scope});
  const status=node('p',{role:'status','aria-live':'polite',class:'muted'});
  const card=node('div',{class:'card flushrows'});
  root.append(node('h2',{},title),intro?node('p',{class:'muted'},intro):null,card,status);
  host.append(root);
  let entries=initial||null,open=new Set(),disposed=false;
  const current=()=>!disposed&&root.isConnected&&isCurrent();
  const fail=e=>{if(current()){status.className='err';status.textContent=e?.message||String(e);}};
  const say=text=>{if(current()){status.className='okmsg';status.textContent=text;}};

  async function refresh(){
    const result=await read('memory?scope='+encodeURIComponent(scope));
    if(!current())return;
    entries=result.entries;draw();
  }
  function editor(entry,body){
    const form=node('form',{class:'memory-editor','data-memory-form':entry?entry.key:'new'});
    const key=node('input',{'aria-label':'Memory key',maxlength:'60',placeholder:'key',required:true,'data-field':'key'});
    const summary=node('input',{'aria-label':'Summary (one line)',maxlength:'160',placeholder:'One-line summary for the index','data-field':'summary'});
    const text=node('textarea',{'aria-label':'Memory body (Markdown)',maxlength:'32768',rows:'10',placeholder:'Markdown body',required:true,'data-field':'body'});
    text.style.width='100%';text.style.boxSizing='border-box';summary.style.width='100%';summary.style.boxSizing='border-box';
    if(entry){key.value=entry.key;key.disabled=true;summary.value=body?.summary??'';text.value=body?.value??'';}
    const save=node('button',{type:'submit',class:'primary','data-action':'save'},entry?'Save memory':'Add memory');
    form.append(entry?null:node('label',{},'Key',key),node('label',{},'Summary',summary),node('label',{},'Body',text),
      node('div',{class:'actions'},save,entry?button('Cancel','cancel',()=>{open.delete(entry.key);draw();}):null));
    form.addEventListener('submit',async event=>{
      event.preventDefault();save.disabled=true;
      try{
        const k=entry?entry.key:key.value.trim();
        await write('context_set',{scope,key:k,value:text.value,summary:summary.value});
        if(!current())return;
        say(entry?`Saved ${k}.`:`Added ${k}.`);open.delete(k);if(!entry){key.value='';summary.value='';text.value='';}
        await refresh();
      }catch(e){fail(e);}finally{save.disabled=false;}
    });
    return form;
  }
  async function expand(entry,cell,mode){
    cell.replaceChildren(node('span',{class:'muted'},'Loading…'));
    let body;
    try{body=await read('memory?scope='+encodeURIComponent(scope)+'&key='+encodeURIComponent(entry.key));}
    catch(e){if(current())cell.replaceChildren(node('span',{class:'err'},e.message));return;}
    if(!current()||!cell.isConnected)return;
    if(mode==='edit'){cell.replaceChildren(editor(entry,body));return;}
    let confirming=false;
    const remove=editable?button('Delete','delete',async()=>{
      if(!confirming){confirming=true;remove.textContent='Confirm delete';return;}
      remove.disabled=true;
      try{await write('context_delete',{scope,key:entry.key});if(!current())return;open.delete(entry.key);say(`Deleted ${entry.key}.`);await refresh();}
      catch(e){fail(e);remove.disabled=false;}
    }):null;
    cell.replaceChildren(node('div',{class:'memory-body'},md(body.value,true)),
      node('div',{class:'muted',style:'margin-top:6px'},`${body.updated_by}, ${new Date(body.updated_at).toLocaleString()}`),
      editable?node('div',{class:'actions'},button('Edit','edit',()=>{open.add(entry.key);void expand(entry,cell,'edit');}),remove):null);
  }
  function draw(){
    if(!entries){card.replaceChildren(node('div',{class:'muted'},'Loading memories…'));return;}
    const table=node('table',{class:'memory-index'});
    table.append(node('thead',{},node('tr',{},node('th',{},'Key'),node('th',{},'Summary'),node('th',{},'Size'))));
    const body=node('tbody');
    for(const entry of entries){
      const expanded=open.has(entry.key);
      const toggle=node('button',{type:'button',class:'link','aria-expanded':String(expanded),'data-memory-key':entry.key},entry.key);
      const row=node('tr',{class:'memory-row'},node('td',{},toggle),node('td',{},entry.summary),node('td',{class:'muted'},size(entry.chars)));
      body.append(row);
      if(expanded){const cell=node('td',{colspan:'3'});body.append(node('tr',{class:'memory-detail','data-memory-detail':entry.key},cell));void expand(entry,cell);}
      toggle.addEventListener('click',()=>{if(open.has(entry.key))open.delete(entry.key);else open.add(entry.key);draw();});
    }
    table.append(body);
    card.replaceChildren(entries.length?table:node('div',{class:'muted'},empty),editable?node('details',{class:'memory-add'},node('summary',{},'Add a memory'),editor()):null);
  }
  draw();
  const ready=initial?Promise.resolve():refresh().catch(fail);
  return {ready,refresh,dispose(){disposed=true;root.remove();}};
}
