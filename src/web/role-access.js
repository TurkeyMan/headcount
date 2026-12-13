// D65 complete projections are separate capabilities. Never synthesize legacy defaults.
export async function loadRoleAccess(read,slug){
  const values=await Promise.allSettled([read('role-editor/'+encodeURIComponent(slug)),read('role-runtime/'+encodeURIComponent(slug)),read('accounts')]);
  const [editor,runtime,catalog]=values.map(value=>value.status==='fulfilled'?value.value:null);
  const editorOK=editor?.slug===slug&&typeof editor.description==='string'&&typeof editor.role_prompt==='string'&&Array.isArray(editor.context)&&Array.isArray(editor.expertise);
  const runtimeOK=runtime?.slug===slug&&typeof runtime.model==='string'&&typeof runtime.account==='string'&&Array.isArray(runtime.worker_models)&&runtime.resolved&&typeof runtime.resolved.model_source==='string';
  const catalogOK=Array.isArray(catalog?.accounts)&&(catalog.default===null||typeof catalog.default==='string');
  return {editor:editorOK?editor:null,runtime:runtimeOK?runtime:null,catalog:catalogOK?catalog:null,allowed:Boolean(editorOK&&runtimeOK&&catalogOK)};
}

export function renderRoleUnavailable({el,host,summary,access}){
  const title=el('h1',{},summary?.title||'Role unavailable'),body=el('section',{class:'card'});
  body.append(el('p',{role:'status'},'Role editing unavailable: required separate grants are missing. Granted summaries remain read-only.'));
  for(const [label,value,available]of [
    ['Title',summary?.title,Boolean(summary)],
    ['Responsibilities',access.editor?.description,Boolean(access.editor)],
    ['Role prompt',access.editor?.role_prompt,Boolean(access.editor)],
    ['Account/model',access.runtime?JSON.stringify({account:access.runtime.account,model:access.runtime.model,resolved:access.runtime.resolved}):null,Boolean(access.runtime)],
    ['Runtime catalog',access.catalog?.accounts.map(account=>account.name).join(', '),Boolean(access.catalog)],
  ])body.append(el('label',{},label,el('textarea',{disabled:true,value:available?value:'',placeholder:available?'':'Unavailable: separate grant required'})));
  body.append(el('button',{type:'button',disabled:true},'Save unavailable'));
  host.replaceChildren(el('div',{class:'top'},title),el('div',{class:'body'},body));
}

export function scopedRoleRuntimePicker({el,slug,access,read,isCurrent}){
  const runtime=access.runtime,catalog=access.catalog;
  const inherited=el('option',{value:'',disabled:Boolean(runtime.account)},runtime.account?'Inherited account unavailable in this projection':'Inherited account (current)');
  const account=el('select',{},inherited,...catalog.accounts.map(value=>el('option',{value:value.name},value.name+' · '+value.provider)));
  account.value=runtime.account;
  const model=el('input',{value:runtime.model}),says=el('p',{class:'muted',role:'status'}),buttons=new Set();
  let request=0,accountAllowed=true,checking=false,selectedResolution=runtime.resolved,error='';
  const pool=runtime.worker_models.length>0;
  if(pool){account.disabled=true;model.disabled=true;}
  function valid(){return accountAllowed&&!checking&&!(runtime.account&&!account.value)&&!(runtime.model&&model.value.trim()==='');}
  function sync(){
    const clearing=runtime.model&&model.value.trim()==='';
    says.textContent=pool?'Worker model list retained; fixed runtime changes unavailable in this checkpoint.':error||(runtime.account&&!account.value?'Clearing an account override is unavailable in this projection.':
      (clearing?'Clearing a model override is unavailable: inherited preview is not granted.':checking?'Selected account resolution unavailable until its separate grant is checked.':
      'Current role resolution: '+(selectedResolution?.account||account.value||'unavailable')+' · '+(selectedResolution?.model||'unreported')+' ('+(selectedResolution?.model_source||'unavailable')+').'));
    for(const button of buttons)button.disabled=!valid();
  }
  account.addEventListener('change',async()=>{
    const sequence=++request,selected=account.value;error='';selectedResolution=null;
    if(selected===runtime.account){accountAllowed=true;checking=false;selectedResolution=runtime.resolved;sync();return;}
    if(!selected){accountAllowed=false;checking=false;error='Clearing an account override is unavailable in this projection.';sync();return;}
    accountAllowed=false;checking=true;sync();
    try{
      const response=await read('role-account-model/'+encodeURIComponent(slug)+'?account='+encodeURIComponent(selected));
      if(!isCurrent()||sequence!==request||account.value!==selected)return;
      if(response?.slug!==slug||response.account!==selected||!(response.model===null||typeof response.model==='string')||typeof response.model_source!=='string')throw Error('Unavailable');
      selectedResolution=response;accountAllowed=true;
    }catch{if(isCurrent()&&sequence===request){error='Selected account resolution unavailable: separate grant required.';accountAllowed=false;}}
    finally{if(isCurrent()&&sequence===request){checking=false;sync();}}
  });
  model.addEventListener('input',sync);sync();
  return {account,model,says,get modelValue(){return model.value.trim();},get valid(){return valid();},bindSave(button){buttons.add(button);sync();}};
}
