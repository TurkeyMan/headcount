// Company identity is registry-owned; this editor changes startup guidance only.
export function mountCompanySettings({host, company, read, write, isCurrent}) {
  const doc=host.ownerDocument;
  let disposed=false, pending=false;
  const current=()=>!disposed&&isCurrent();
  const node=(tag,text,attrs={})=>{const n=doc.createElement(tag);if(text!=null)n.textContent=text;for(const[k,v]of Object.entries(attrs))n.setAttribute(k,v);return n;};
  const root=node('div',null,{class:'body company-settings'});
  const status=node('p','Loading startup guidance…',{role:'status','aria-live':'polite'});
  root.append(node('h1','Company'));
  if(!company||typeof company.id!=='string'||typeof company.name!=='string') {
    root.append(node('p','Registered company identity unavailable. Select a registered company.'));
    host.replaceChildren(root);return {dispose(){disposed=true;root.remove();}};
  }
  // Copy identity before any await. Never use a guidance label as registry identity.
  const identity={id:company.id,name:company.name};
  root.append(node('p',`Registered company: ${identity.name}`),node('p',`Company ID: ${identity.id}`),
    node('p','Registered identity is read-only. Startup guidance does not rename the company.'),status);
  host.replaceChildren(root);
  function render(value) {
    if(!current())return;
    if(typeof value?.exists!=='boolean'||value.can_edit!==true||
      (value.exists?typeof value.company?.name!=='string'||typeof value.company?.text!=='string':value.company!==null))
      throw Error('Invalid company guidance response');
    status.textContent='';
    const form=node('form',null,{class:'card'}),heading=node('h2','Company startup guidance');
    const name=node('input',null,{type:'text',required:'',maxlength:'160','data-company-guidance':'name'});
    name.value=value.company?.name??'';name.style.width='100%';name.style.boxSizing='border-box';
    const text=node('textarea',null,{maxlength:'8000',rows:'10','data-company-guidance':'text'});
    text.value=value.company?.text??'';text.style.width='100%';text.style.boxSizing='border-box';
    const nameLabel=node('label','Startup guidance organization label');nameLabel.append(name);
    const textLabel=node('label','Company guidance');textLabel.append(text);
    const confirmation=node('input',null,{type:'checkbox','data-company-guidance':'confirm'});
    const confirmLabel=node('label',null);confirmLabel.style.display='block';
    confirmLabel.append(confirmation,doc.createTextNode(' I confirm the first save enables repository startup templates for future session prompts in this company.'));
    const save=node('button','Save startup guidance',{type:'submit'});
    const lock=()=>{name.disabled=pending;text.disabled=pending;confirmation.disabled=pending;save.disabled=pending||!name.value.trim()||(!value.exists&&!confirmation.checked);};
    name.addEventListener('input',lock);confirmation.addEventListener('change',lock);
    form.append(heading,nameLabel,textLabel,node('p','Used for future session prompt inputs. Running sessions and existing instruction files are not updated. Concurrent saves use the existing last-writer-wins behavior.'));
    if(!value.exists)form.append(node('p','No startup guidance record exists. Creating one also enables repository startup templates.'),confirmLabel);
    form.append(save);root.append(form);lock();
    form.addEventListener('submit',async event=>{
      event.preventDefault();
      if(!current()||pending||!form.reportValidity()||!name.value.trim()||(!value.exists&&!confirmation.checked))return;
      const args={company:{name:name.value.trim(),text:text.value}};
      pending=true;lock();status.textContent=`Saving startup guidance for ${identity.name}…`;
      try {
        await write(args);
        if(!current())return;
        // Read back the authorized original-company projection; no optimistic value.
        const next=await read();
        if(!current())return;
        pending=false;form.remove();render(next);
        status.textContent=`Startup guidance saved for ${identity.name}.`;
      } catch(error) {
        if(!current())return;
        // A transport/readback failure may follow a committed write. Leave this
        // form locked: the existing app journal owns origin-bound Check outcomes.
        status.textContent=`${error.message||'Save outcome unavailable.'} Check the original company before another save; nothing was resent.`;
      }
    });
  }
  void Promise.resolve().then(()=>{if(current())return read();}).then(value=>{if(current())render(value);}).catch(error=>{
    if(current())status.textContent=`Startup guidance unavailable: ${error.message||'Permission denied'}`;
  });
  return {dispose(){disposed=true;root.remove();}};
}
