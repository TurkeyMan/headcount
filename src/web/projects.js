// D65 summary-only renderer. Authority and accepted-write tracking stay in injected scopes.
const fields=['slug','name','lead','status','health','now'];
const statuses=['active','paused','complete'],health=['green','amber','red'];
export function projectSummaries(value) {
  if(!Array.isArray(value))throw Error('Projects unavailable: invalid summary response');
  const seen=new Set();
  return value.map(row=>{
    if(!row||Object.keys(row).some(key=>!fields.includes(key))||
      !['slug','name','now'].every(key=>typeof row[key]==='string')||!row.slug||seen.has(row.slug)||
      !(row.lead===null||typeof row.lead==='string')||!statuses.includes(row.status)||!health.includes(row.health))
      throw Error('Projects unavailable: invalid summary response');
    seen.add(row.slug);return Object.freeze(Object.fromEntries(fields.map(key=>[key,row[key]])));
  });
}

export function mountProjects({host,sidebarHost,scope,recoverySource,observations,mountProjectSettings}) {
  if(!host||!sidebarHost||typeof scope!=='function')throw Error('Project hosts and bound scope required');
  const doc=host.ownerDocument,states=new Map();
  let company=null,epoch=0,request=0,visible=false,disposed=false,rows=[],authorized=false,selected=null,formState;
  const node=(tag,text,attrs={})=>{const n=doc.createElement(tag);if(text!=null)n.textContent=text;for(const [key,value]of Object.entries(attrs))n.setAttribute(key,value);return n;};
  const button=(label,run)=>{const n=node('button',label,{type:'button'});n.addEventListener('click',run);return n;};
  const title=node('h1','Projects'),caption=node('p','Select a company to manage projects.'),note=node('p','',{role:'status','aria-live':'polite'});
  const list=node('div','',{class:'project-list'}),editor=node('section','',{class:'project-editor'}),bar=node('div','',{class:'project-actions'});
  const create=button('New project',()=>select({kind:'create'})),refreshButton=button('Refresh',()=>refresh());bar.append(create,refreshButton);
  host.classList.add('projects-view');host.replaceChildren(title,caption,note,editor);sidebarHost.replaceChildren(bar,list);
  const state=()=>{if(!states.has(company.id))states.set(company.id,{selected:null,drafts:new Map()});return states.get(company.id);};
  const active=token=>!disposed&&company&&token.epoch===epoch&&token.id===company.id;
  const token=()=>({id:company.id,epoch});
  const sameForm=form=>!disposed&&formState===form&&active(form.captured)&&visible;
  function matchingObservation(recovery){
    const latest=observations?.().find(item=>item.origin?.companyId===recovery.origin.companyId&&item.origin?.key===recovery.origin.key);
    return latest&&latest.operation===recovery.operation&&JSON.stringify(latest.origin)===recovery.originJSON&&JSON.stringify(latest.command)===recovery.commandJSON?latest:null;
  }
  async function recoveryChanged(outcome){
    const form=formState,recovery=form?.draft.recovery;
    if(!recovery||!sameForm(form)||form.recoveryPromise||!['success','error'].includes(outcome.status)||
      outcome.recoveryId!==recovery.id||JSON.stringify(outcome.origin)!==recovery.originJSON)return;
    const observed=matchingObservation(recovery);
    if(!observed||observed.state!==(outcome.status==='success'?'succeeded':'failed'))return;
    form.recoveryPromise=Promise.resolve().then(async()=>{
      try{
        // A terminal generic Check is not entitlement to project details. Re-read
        // the current activation's authorized D65 summary before enabling edits.
        const next=projectSummaries(await scope({kind:'management',id:'projects-list'}).read('projects'));
        if(!sameForm(form)||form.draft.recovery!==recovery)return;
        const latest=matchingObservation(recovery);
        if(!latest||latest.state!==observed.state)return;
        const row=next.find(row=>row.slug===(form.draft.base?.slug||form.draft.values.slug.trim()));
        if(latest.state==='succeeded'&&!row)throw Error('Confirmed action; project summary unavailable');
        rows=next;authorized=true;drawList();
        if(form.draft.base&&row)form.draft.base={...row};
        form.draft.unknown=false;form.draft.recovery=null;form.draft.error='';
        form.error.textContent='';form.result.textContent=latest.state==='succeeded'?'Action confirmed; authorized summary refreshed.':'Action rejected; inputs retained for review.';
        form.lock();
      }catch(error){if(sameForm(form)){clear();note.textContent=error.message||'Projects unavailable.';}}
      finally{form.recoveryPromise=null;}
    });
    await form.recoveryPromise;
  }
  const offRecovery=recoverySource?.subscribe(outcome=>{void recoveryChanged(outcome);});
  function controls(){create.disabled=!authorized;refreshButton.disabled=!company;}
  function clear(){rows=[];authorized=false;selected=null;formState=null;list.replaceChildren();editor.replaceChildren();controls();}
  function drawList(){
    list.replaceChildren();
    if(!rows.length)list.append(node('p','No projects in this company.'));
    for(const row of rows){
      const b=button(row.name+' · P:'+row.slug,()=>select({kind:'project',slug:row.slug}));b.setAttribute('data-project',row.slug);
      b.setAttribute('aria-pressed',String(selected?.kind==='project'&&selected.slug===row.slug));
      const meta=node('span',row.status+' · '+row.health+' · '+(row.lead?'@'+row.lead:'No lead')+(row.now?' · '+row.now:''));
      b.append(meta);list.append(b);
    }
  }
  function select(identity){
    if(!company||!authorized)return;
    selected=Object.freeze({...identity});state().selected=selected;drawList();drawEditor();
  }
  function drawEditor(){
    editor.replaceChildren();formState=null;if(!selected||!authorized)return;
    const existing=selected.kind==='create'?null:rows.find(row=>row.slug===selected.slug);if(selected.kind==='project'&&!existing)return;
    // Create and edit identities never inhabit the project-slug namespace.
    const drafts=state().drafts,key=JSON.stringify([selected.kind,selected.kind==='project'?selected.slug:null]);
    if(!drafts.has(key))drafts.set(key,{base:existing?{...existing}:null,values:existing?{...existing,lead:existing.lead||''}:{slug:'',name:'',lead:'',status:'active',health:'green',now:''},error:'',busy:false,unknown:false});
    const draft=drafts.get(key),captured=token(),bound=scope({kind:'management',id:'project:'+key,label:existing?'P:'+existing.slug:'New project'},
      {successMessage:'Project saved',failureMessage:'Project save failed. Check the entered values.'});
    const form=node('form'),inputs={},error=node('p',draft.error,{role:'alert'}),result=node('p','',{role:'status'});
    for(const field of fields){
      const label=node('label',({slug:'Project ID',name:'Name',lead:'Lead handle',status:'Status',health:'Health',now:'Current state'})[field]);
      let input;
      if(field==='status'||field==='health'){
        input=node('select');for(const value of field==='status'?statuses:health){const option=node('option',value,{value});option.value=value;input.append(option);}
      }else input=node(field==='now'?'textarea':'input');
      input.setAttribute('name',field);input.value=draft.values[field];
      input.disabled=(field==='slug'&&Boolean(existing))||(field==='status'&&!existing)||draft.busy||draft.unknown;
      input.addEventListener('input',()=>{draft.values[field]=input.value;});input.addEventListener('change',()=>{draft.values[field]=input.value;});
      inputs[field]=input;label.append(input);form.append(label);
    }
    if(!existing)form.append(node('p','New projects start Active. Edit the project after creation to change its status.'));
    form.append(node('p',existing?'A blank lead keeps the current lead.':'Leave the lead blank to use the authenticated creator.'));
    const save=node('button',existing?'Save changes':'Create project',{type:'submit'});save.disabled=draft.busy||draft.unknown;
    const lock=()=>{save.disabled=draft.busy||draft.unknown;for(const [field,input]of Object.entries(inputs))input.disabled=draft.busy||draft.unknown||(field==='slug'&&Boolean(existing))||(field==='status'&&!existing);};
    form.addEventListener('submit',async event=>{
      event.preventDefault();if(!active(captured)||!authorized||draft.busy||draft.unknown)return;
      const values={...draft.values},args={slug:existing?existing.slug:values.slug.trim()};
      if(!args.slug||!values.name.trim()){draft.error='Project ID and name are required.';error.textContent=draft.error;return;}
      if(!existing&&(!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(args.slug)||args.slug.length>60)){
        draft.error='Use an ID of up to 60 lowercase letters, numbers and hyphens.';error.textContent=draft.error;return;
      }
      if(!existing&&rows.some(row=>row.slug===args.slug)){
        draft.error='This project ID already exists. Select it from the list to edit.';error.textContent=draft.error;return;
      }
      for(const field of ['name','lead','status','health','now']){
        if(field==='status'&&!existing)continue;
        if(field==='lead'&&!values.lead.trim())continue;
        const value=field==='lead'?values.lead.trim().replace(/^@/,''):values[field];
        if(!existing||value!==(draft.base[field]??''))args[field]=value;
      }
      if(Object.keys(args).length===1){result.textContent='No changes.';return;}
      draft.busy=true;draft.error='';error.textContent='';lock();
      try {
        await bound.tool('project_define',args);
        // Only this origin's unchanged editor is cleared. No result text is rendered.
        drafts.delete(key);
        if(active(captured)){
          if(formState?.draft===draft){selected=null;state().selected=null;editor.replaceChildren();formState=null;}
          note.textContent='Project saved.';await refresh();
        }
      }catch(failure){
        if(failure.code==='ORIGIN_WRITE_COMPLETED'){drafts.delete(key);return;}
        draft.error=failure.code==='OUTCOME_UNKNOWN'?'Outcome unknown for '+companyName(captured.id)+'. Do not resend.':failure.message;
        if(failure.code==='OUTCOME_UNKNOWN'){
          draft.unknown=true;
          const observation=failure.observation;
          if(observation?.origin&&Number.isSafeInteger(observation.operation)&&observation.command){
            draft.recovery={id:JSON.stringify([observation.origin.companyId,observation.origin.key,observation.operation]),
              origin:structuredClone(observation.origin),operation:observation.operation,
              originJSON:JSON.stringify(observation.origin),commandJSON:JSON.stringify(observation.command)};
          }
        }
        if(active(captured))error.textContent=draft.error;
        for(const outcome of recoverySource?.outcomes()||[])void recoveryChanged(outcome);
      }finally{
        draft.busy=false;
        if(!disposed&&company?.id===captured.id&&formState?.draft===draft){
          // A later activation may display this same origin-owned draft while its
          // request completes. Update only controls/status, never focus or inputs.
          formState.lock();formState.error.textContent=draft.error;
          if(!drafts.has(key)){
            formState.save.disabled=true;
            formState.result.textContent='Earlier save completed. Select the project again to view saved values.';
            if(visible)void refresh();
          }
        }
      }
    });
    form.append(save,error,result);editor.append(form);formState={draft,inputs,save,lock,error,result,captured,recoveryPromise:null};
    if(existing&&mountProjectSettings){
      const settings=node('div',null,{class:'project-settings'});
      editor.append(settings);
      mountProjectSettings(settings,existing.slug,()=>active(captured)&&editor.contains(settings));
    }
    for(const outcome of recoverySource?.outcomes()||[])void recoveryChanged(outcome);
  }
  function companyName(id){return states.get(id)?.name||id;}
  async function refresh(){
    if(!company||!visible||disposed)return;
    const captured=token(),sequence=++request;
    try{
      const bound=scope({kind:'management',id:'projects-list'});
      const next=projectSummaries(await bound.read('projects'));
      if(!active(captured)||sequence!==request)return;
      rows=next;authorized=true;note.textContent='';controls();drawList();
      // A refresh never replaces an open form, its draft/error or keyboard focus.
      if(!formState&&selected)drawEditor();
    }catch(error){if(active(captured)&&sequence===request){clear();note.textContent=error.message||'Projects unavailable.';}}
  }
  return {
    setContext(next){epoch++;request++;company=next?Object.freeze({...next}):null;clear();
      caption.textContent=company?company.name+' projects':'Select a company to manage projects.';
      note.textContent='';if(company){const s=state();s.name=company.name;selected=s.selected;if(visible)void refresh();}else{visible=false;host.hidden=true;}},
    setVisible(next){if(visible===Boolean(next))return;visible=Boolean(next);host.hidden=!visible;if(visible&&company)void refresh();else request++;},
    refresh,
    openProject(slug){if(!company||typeof slug!=='string'||!slug)return;selected=Object.freeze({kind:'project',slug});state().selected=selected;if(authorized){drawList();drawEditor();}},
    snapshot:()=>({companyId:company?.id||null,selected,authorized,rows:rows.map(row=>({...row}))}),
    dispose(){disposed=true;epoch++;request++;offRecovery?.();host.replaceChildren();sidebarHost.replaceChildren();},
  };
}
