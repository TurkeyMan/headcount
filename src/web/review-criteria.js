// T-245: company and project review criteria, edited as ordered lists. Each list saves on its own (replaces it in full).
export function mountReviewCriteria({host, read, write, isCurrent, project}) {
  const doc=host.ownerDocument;
  let disposed=false;
  const current=()=>!disposed&&isCurrent();
  const node=(tag,text,attrs={})=>{const n=doc.createElement(tag);if(text!=null)n.textContent=text;for(const[k,v]of Object.entries(attrs))n.setAttribute(k,v);return n;};
  const root=node('div',null,{class:'body review-criteria'});
  const status=node('p','Loading review criteria…',{role:'status','aria-live':'polite'});
  root.append(node('h2','Review criteria'),
    node('p','Every review round must check off each criterion by id: company criteria first, then the ticket\'s project. A PASS needs them all met. A round keeps the list as it was when review was requested.'),status);
  host.append(root);
  const ID=/^[a-z0-9][a-z0-9-]{0,39}$/;
  /** One list editor. save(list) persists it; scope labels the card. */
  function listEditor(title,scope,initial,save) {
    const card=node('form',null,{class:'card','data-review-criteria':scope});
    const rows=node('ol');const note=node('p',null,{role:'status'});
    let pending=false;
    const items=initial.map(c=>({...c}));
    const add=node('button','Add criterion',{type:'button','data-action':'add'});
    const submit=node('button','Save criteria',{type:'submit'});
    function draw() {
      rows.replaceChildren(...items.map((c,i)=>{
        const li=node('li');
        const id=node('input',null,{type:'text',required:'',maxlength:'40',pattern:'[a-z0-9][a-z0-9-]*','aria-label':'Criterion id','data-field':'id'});
        id.value=c.id;id.addEventListener('input',()=>{c.id=id.value.trim();});
        const text=node('textarea',null,{required:'',maxlength:'1000',rows:'2','aria-label':'Criterion','data-field':'text'});
        text.value=c.text;text.style.width='100%';text.style.boxSizing='border-box';text.addEventListener('input',()=>{c.text=text.value;});
        const move=(d,label,action)=>{const b=node('button',label,{type:'button','data-action':action,'aria-label':`${action} ${c.id||'criterion'}`});
          b.disabled=pending||i+d<0||i+d>=items.length;b.addEventListener('click',()=>{[items[i],items[i+d]]=[items[i+d],items[i]];draw();});return b;};
        const remove=node('button','Remove',{type:'button','data-action':'remove'});remove.disabled=pending;
        remove.addEventListener('click',()=>{items.splice(i,1);draw();});
        li.append(id,move(-1,'↑','up'),move(1,'↓','down'),remove,text);
        for(const n of [id,text])n.disabled=pending;
        return li;
      }));
      add.disabled=pending||items.length>=30;submit.disabled=pending;
    }
    add.addEventListener('click',()=>{items.push({id:'',text:''});draw();});
    card.addEventListener('submit',async event=>{
      event.preventDefault();
      if(!current()||pending)return;
      const list=items.map(c=>({id:c.id.trim(),text:c.text.trim()}));
      const bad=list.find(c=>!ID.test(c.id)||!c.text);
      if(bad){note.textContent='Each criterion needs an id (lowercase letters, digits, hyphens) and text.';return;}
      if(new Set(list.map(c=>c.id)).size!==list.length){note.textContent='Criterion ids must be unique.';return;}
      pending=true;draw();note.textContent='Saving…';
      try {
        await save(list);
        if(!current())return;
        pending=false;draw();note.textContent=`Saved ${list.length} ${list.length===1?'criterion':'criteria'}. New review rounds use ${list.length===1?'it':'them'}.`;
      } catch(error) {
        if(!current())return;
        pending=false;draw();note.textContent=`${error.message||'Save failed.'} Nothing else changed.`;
      }
    });
    card.append(node('h3',title),rows,add,submit,note);draw();
    return card;
  }
  void Promise.resolve().then(()=>{if(current())return read();}).then(value=>{
    if(!current())return;
    if(!Array.isArray(value?.company)||!Array.isArray(value?.projects))throw Error('Invalid review criteria response');
    status.textContent='';
    if(project===undefined){
      root.append(listEditor('Company','company',value.company,list=>write({review_criteria:{company:list}})));
      return;
    }
    const selected=value.projects.find(entry=>entry.slug===project);
    if(selected)
      root.append(listEditor('Project '+selected.name,'project:'+project,selected.criteria,
        list=>write({review_criteria:{projects:[{slug:project,criteria:list}]}})));
  }).catch(error=>{
    if(current())status.textContent=`Review criteria unavailable: ${error.message||'Permission denied'}`;
  });
  return {dispose(){disposed=true;root.remove();}};
}
