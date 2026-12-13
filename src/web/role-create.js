// D72 create-only UI; display hints never establish a grant. No existing-role editor.
export function mountRoleCreate({host,scope,recoverySource,observations,canShow}) {
  const doc=host.ownerDocument,states=new Map();
  let company=null,epoch=0,reads=0,visible=false,disposed=false,rows=[],authorized=false,form;
  const node=(tag,text,attrs={})=>{const n=doc.createElement(tag);if(text!=null)n.textContent=text;for(const [key,value]of Object.entries(attrs))n.setAttribute(key,value);return n;};
  const heading=node('h1','Create role'),note=node('p','',{role:'status'}),body=node('section',null,{class:'card'});
  host.replaceChildren(heading,note,body);
  const current=t=>!disposed&&company&&company.id===t.id&&epoch===t.epoch;
  const token=()=>({id:company.id,epoch});
  const draft=()=>{if(!states.has(company.id))states.set(company.id,{values:{slug:'',title:'',kind:'standing',reports_to:''},busy:false,unknown:false,error:'',recovery:null});return states.get(company.id);};
  const active=f=>form===f&&current(f.token)&&visible;
  const match=recovery=>observations().find(o=>o.origin?.companyId===recovery.origin.companyId&&o.origin?.key===recovery.origin.key&&o.operation===recovery.operation&&JSON.stringify(o.origin)===recovery.originJSON&&JSON.stringify(o.command)===recovery.commandJSON);
  async function recovered(outcome) {
    const f=form,r=f?.draft.recovery;
    if(!r||!active(f)||f.checking||outcome.recoveryId!==r.id||JSON.stringify(outcome.origin)!==r.originJSON||!['success','error'].includes(outcome.status))return;
    const o=match(r);if(!o||o.state!==(outcome.status==='success'?'succeeded':'failed'))return;
    f.checking=true;
    try {
      const next=await summaries(scope({kind:'management',id:'role-create-summary'}).read('positions'));
      if(!active(f)||f.draft.recovery!==r||match(r)?.state!==o.state)return;
      rows=next;authorized=true;f.draft.unknown=false;f.draft.recovery=null;
      f.draft.error=outcome.status==='error'?'Role creation rejected. Inputs retained.':'';
      f.error.textContent=f.draft.error;f.result.textContent=outcome.status==='success'?'Role creation confirmed. Authorized summaries refreshed.':'Action rejected; review the entered values.';f.lock();
    }catch{if(active(f)){authorized=false;note.textContent='Roles unavailable: a current summary grant is required.';f.lock();}}
    finally{f.checking=false;}
  }
  const off=recoverySource.subscribe(o=>{void recovered(o);});
  async function summaries(promise) {
    const value=await promise;
    if(!Array.isArray(value)||value.some(r=>!r||typeof r.slug!=='string'||typeof r.title!=='string'))throw Error('Invalid role summaries');
    return value.map(r=>({slug:r.slug,title:r.title}));
  }
  function draw(){
    body.replaceChildren();form=null;
    if(!company||!canShow()||!authorized)return;
    const d=draft(),captured=token(),bound=scope({kind:'management',id:'role-create',label:'Create role'},
      {successMessage:'Role created',failureMessage:'Role creation failed. Inputs retained.'});
    const element=node('form'),inputs={},error=node('p',d.error,{role:'alert'}),result=node('p','',{role:'status'});
    for(const field of ['slug','title','kind','reports_to']){
      const label=node('label',({slug:'Role ID',title:'Title',kind:'Kind',reports_to:'Reports to (optional)'})[field]);
      const input=node(field==='kind'||field==='reports_to'?'select':'input');input.setAttribute('name',field);
      const options=field==='kind'?[['standing','Standing role'],['worker','Worker pool (dispatch unavailable)']]:field==='reports_to'?[['','No reporting role'],...rows.map(r=>[r.slug,r.title])]:[];
      for(const [value,text]of options){const option=node('option',text,{value});option.value=value;input.append(option);}
      input.value=d.values[field];
      const changed=()=>{d.values[field]=input.value;lock();};input.addEventListener('input',changed);input.addEventListener('change',changed);
      inputs[field]=input;label.append(input);element.append(label);
    }
    const save=node('button','Create role',{type:'submit'});
    const lock=()=>{save.disabled=!authorized||!canShow()||d.busy||d.unknown;for(const input of Object.values(inputs))input.disabled=d.busy||d.unknown;};
    const f={draft:d,token:captured,error,result,lock,save};form=f;lock();
    element.append(node('p','Create only. An occupied ID is rejected; this form cannot update a role or dispatch workers.'),save,error,result);
    element.addEventListener('submit',async event=>{
      event.preventDefault();if(!active(f)||!canShow()||!authorized||d.busy||d.unknown)return;
      const values={...d.values},args={slug:values.slug.trim(),title:values.title.trim(),kind:values.kind};
      if(!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(args.slug)||args.slug.length>60||!args.title||!['standing','worker'].includes(args.kind)){
        error.textContent=d.error='Use a lowercase ID, title and valid kind.';return;
      }
      if(rows.some(r=>r.slug===args.slug)){error.textContent=d.error='This ID is occupied. Use the existing role editor to update it.';return;}
      if(values.reports_to){if(!rows.some(r=>r.slug===values.reports_to)){error.textContent=d.error='Reporting role unavailable.';return;}args.reports_to=values.reports_to;}
      d.busy=true;d.error='';error.textContent='';lock();
      try{
        await bound.tool('position_define',args,{expect:{intent:'create'}});
        d.values={slug:'',title:'',kind:'standing',reports_to:''};
        if(active(f)){await refresh();if(current(captured))note.textContent='Role created in '+company.name+'.';}
      }catch(failure){
        if(failure.code==='ORIGIN_WRITE_COMPLETED'){d.values={slug:'',title:'',kind:'standing',reports_to:''};d.error='';return;}
        d.error=failure.code==='OUTCOME_UNKNOWN'?'Outcome unknown for '+bound.origin.companyName+'. Do not resend.':'Role creation failed. Inputs retained.';
        if(failure.code==='OUTCOME_UNKNOWN'){
          d.unknown=true;const o=failure.observation;
          if(o?.origin&&Number.isSafeInteger(o.operation)&&o.command)d.recovery={id:JSON.stringify([o.origin.companyId,o.origin.key,o.operation]),origin:structuredClone(o.origin),originJSON:JSON.stringify(o.origin),operation:o.operation,commandJSON:JSON.stringify(o.command)};
        }
        if(active(f))error.textContent=d.error;
        for(const outcome of recoverySource.outcomes())void recovered(outcome);
      }finally{
        d.busy=false;if(form?.draft===d){form.lock();form.error.textContent=d.error;if(form!==f&&!d.values.slug&&!d.unknown)void refresh();}
      }
    });
    body.append(element);
    for(const outcome of recoverySource.outcomes())void recovered(outcome);
  }
  async function refresh(){
    if(!company||!visible||disposed)return;
    if(!canShow()){reads++;authorized=false;form=null;body.replaceChildren();note.textContent='Role creation unavailable.';return;}
    const captured=token(),sequence=++reads;authorized=false;body.replaceChildren();form=null;note.textContent='Loading authorized role summaries…';
    try{
      const next=await summaries(scope({kind:'management',id:'role-create-summary'}).read('positions'));
      if(!current(captured)||sequence!==reads||!visible)return;
      rows=next;authorized=true;note.textContent=company.name+' · Create role';draw();
    }catch{if(current(captured)&&sequence===reads){note.textContent='Roles unavailable: a current summary grant is required.';body.replaceChildren();}}
  }
  return {refresh,
    setContext(next){epoch++;reads++;company=next?Object.freeze({...next}):null;authorized=false;rows=[];form=null;body.replaceChildren();note.textContent=company?'Select Create role to continue.':'No company selected';if(visible&&company)void refresh();},
    setVisible(value){visible=Boolean(value);host.hidden=!visible;if(visible)void refresh();else{reads++;form=null;body.replaceChildren();}},
    dispose(){if(disposed)return;disposed=true;epoch++;reads++;off();form=null;host.replaceChildren();},
  };
}
