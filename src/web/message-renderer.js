// Context-bound transport is supplied by the shell/company adapter. This module never discovers a home.
// detailHref(destination) optionally links a pane back to the caller's canonical view.
// dismissJournal(journal) is the caller's explicit removal of a journalled unknown write; it resolves true only
// when that exact entry was removed. The renderer never resends from Check or Dismiss.
export function createMessageRenderer({read, write, me, renderMessage, renderSessionInfo, reconcile, observations, detailHref, dismissJournal, pollMs = 2500}) {
  return function mountDestination({element, destination, origin, signal, isCurrent, action, draft}) {
    const doc=element.ownerDocument;
    const el=(tag,cls,text)=>{const n=doc.createElement(tag);n.className=cls;if(text)n.textContent=text;return n;};
    const metadata=el('div','message-metadata'), messages=el('div','msgs'), tray=el('div','attbar'), box=el('textarea',''), send=el('button','primary','Send'), error=el('div','err');
    error.setAttribute('role','status');
    const check=el('button','','Check outcome');check.type='button';
    const journalCheck=el('a','message-journal-check','Check'),journalDismiss=el('button','','Dismiss');journalDismiss.type='button';
    const journal=el('div','message-journal');journal.append(journalCheck,journalDismiss);journal.hidden=true;
    const composer=el('div','composer');composer.append(box,send,check);
    const href=typeof detailHref==='function'?detailHref(destination):null;
    if(href){const details=el('a','message-pane-details','Open full view');details.href=href;element.append(details);}
    element.append(metadata,messages,tray,error,journal,composer);
    box.placeholder=destination.view==='session'?'Type into this session. Only this agent sees it.':'Write a message. Enter to send, Shift+Enter for a new line.';
    let sequence=0, signature, conversation=draft.state.conversation, timer, disposed=false;
    const valid=()=>!disposed&&isCurrent()&&!signal.aborted;
    function drawDraft() {
      if(!valid())return;
      if(box.value!==draft.state.text)box.value=draft.state.text;
      // Editing remains enabled during FileReader/network work; later edits belong to a later send.
      send.disabled=draft.state.busy||Boolean(draft.state.uncertain);
      const journalled=draft.state.uncertain?.journal;
      journal.hidden=!journalled;
      if(journalled){journalCheck.href=journalled.href;journalDismiss.disabled=typeof dismissJournal!=='function';}
      check.hidden=!draft.state.uncertain||Boolean(journalled);check.disabled=!reconcile||Boolean(draft.state.uncertain?.checking);
      check.title=draft.state.uncertain&&!draft.state.uncertain.reconcilable?'Refresh recorded status. A server check requires acknowledgement. Do not resend.':'';error.textContent=draft.state.error;tray.replaceChildren();
      for(const item of draft.state.files) {
        const thumb=el('div','thumb'),image=el('img',''),remove=el('button','','Remove');image.src=item.url;image.alt=item.name;remove.type='button';remove.setAttribute('aria-label','Remove '+item.name);
        remove.addEventListener('click',()=>{const i=draft.state.files.indexOf(item);if(i>=0){draft.state.files.splice(i,1);URL.revokeObjectURL(item.url);draft.changed();}});
        thumb.append(image,remove);tray.append(thumb);
      }
      tray.hidden=!draft.state.files.length;
    }
    const unsubscribe=draft.subscribe(drawDraft);
    box.addEventListener('input',()=>draft.setText(box.value));
    function add(files) {
      draft.state.error='';
      for(const file of files) {
        if(!['image/png','image/jpeg','image/gif','image/webp'].includes(file.type)){draft.state.error='Use PNG, JPEG, GIF or WebP images.';continue;}
        if(file.size>5*1024*1024){draft.state.error='Each image must be at most 5 MB.';continue;}
        if(draft.state.files.length>=4){draft.state.error='At most 4 images per message.';break;}
        draft.state.files.push({file,name:file.name||'pasted-image',url:URL.createObjectURL(file)});
      }
      draft.changed();
    }
    if(destination.view!=='session') {
      box.addEventListener('paste',e=>{if(e.clipboardData?.files.length&&!e.clipboardData.types.includes('text/plain')){e.preventDefault();add([...e.clipboardData.files]);}});
      element.addEventListener('dragover',e=>{if([...e.dataTransfer.types].includes('Files'))e.preventDefault();},{signal});
      element.addEventListener('drop',e=>{if(e.dataTransfer?.files.length){e.preventDefault();add([...e.dataTransfer.files]);}},{signal});
    }
    const encode=files=>Promise.all(files.map(async item=>({name:item.name,data:await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result).replace(/^data:[^,]*,/,''));reader.onerror=()=>reject(reader.error||new Error('Image read failed'));reader.readAsDataURL(item.file);})})));
    async function load() {
      if(!valid())return;
      const asked=++sequence;
      try {
        let data, staff;
        if(destination.view==='session') {
          staff=await read(origin,'staff/'+encodeURIComponent(destination.id),signal);
          if(asked!==sequence||!valid())return;
          data=await read(origin,'session/'+encodeURIComponent(destination.sessionId)+'/log?tail=400',signal);
        } else {
          if(destination.kind==='worker'&&!conversation) {
            const staff=await read(origin,'staff/'+encodeURIComponent(destination.id),signal);
            if(asked!==sequence||!valid())return;
            conversation=draft.state.conversation||staff.dm;
          }
          if(conversation||destination.kind==='conversation') {
            conversation=conversation||destination.id;
            data=await read(origin,'conversation/'+encodeURIComponent(conversation),signal);
          } else data={messages:[],members:[]};
        }
        if(asked!==sequence||!valid())return;
        if(destination.view==='session') {
          metadata.textContent='Session '+destination.sessionId+' · Only this agent sees session input.';
          const session=staff.sessions?.find(s=>s.id===destination.sessionId);
          composer.hidden=!session||!['running','idle','queued'].includes(session.status);
          if(renderSessionInfo)renderSessionInfo(metadata,session,staff,origin);
        } else {
          const others=(data.members||[]).filter(m=>m!=='@'+me&&m!=='@'+destination.id);
          metadata.textContent=destination.kind==='worker'?(others.length?'Also in '+conversation+': '+others.join(', ')+'. Not private.':''):[data.id,data.title,(data.members||[]).join(' ')].filter(Boolean).join(' · ');
        }
        const list=destination.view==='session'?data:data.messages;
        const next=JSON.stringify([list,destination.view==='session'?{}:data.ticket_refs||{}]);
        if(next===signature)return;
        const atBottom=signature===undefined||messages.scrollHeight-messages.scrollTop-messages.clientHeight<60;
        signature=next;messages.replaceChildren();
        for(const item of list) {
          if(renderMessage)messages.append(renderMessage(item,destination,data));
          else {const entry=el('div','msg');entry.append(el('div','who',item.author||item.kind),el('div','text',item.body??item.text));messages.append(entry);}
        }
        if(!list.length)messages.append(el('div','muted','No messages yet.'));
        if(atBottom)messages.scrollTop=messages.scrollHeight;
      } catch(error) {if(asked===sequence&&valid()&&error.name!=='AbortError')metadata.textContent=error.message;}
    }
    async function submit() {
      if(!valid()||draft.state.busy||draft.state.uncertain||(!draft.state.text.trim()&&!draft.state.files.length))return;
      // Capture origin and destination before FileReader yields; never read the shell's current company here.
      const initialConversation=draft.state.conversation||conversation;
      let command, operationFloor=0;
      const dispatch=(name,args)=>{operationFloor=(observations?.()||[]).reduce((max,o)=>Math.max(max,o.operation),0);command={name,args};return write(origin,name,args);};
      try {
        await action(()=>draft.submit(async(text,images)=>{
          if(destination.view==='session') {await dispatch('session_input',{session:destination.sessionId,text});return null;}
          const conv=draft.state.conversation||initialConversation;
          if(destination.kind==='conversation'||conv) {await dispatch('conv_post',{conversation:conv||destination.id,message:text,images});return conv||destination.id;}
          const result=String(await dispatch('conv_open',{members:[destination.id],message:text,images})).replace(/^Opened /,'');
          conversation=result;return result;
        },encode,{origin,command:()=>command,operationFloor:()=>operationFloor}));
        if(valid()){conversation=draft.state.conversation||conversation;await load();}
      } catch {} // The destination draft and external origin outcome retain the error.
    }
    check.addEventListener('click',async()=>{check.disabled=true;try{await reconcile(origin);if(valid()){conversation=draft.state.conversation||conversation;await load();}}catch{}finally{drawDraft();}});
    journalDismiss.addEventListener('click',async()=>{
      const entry=draft.state.uncertain?.journal;if(!entry||typeof dismissJournal!=='function')return;
      journalDismiss.disabled=true;
      try{if(!await dismissJournal(entry))draft.state.error='The unknown outcome could not be dismissed. It is still recorded.';}
      catch(error){draft.state.error=error.message;}
      finally{draft.changed();}
    });
    send.addEventListener('click',submit);
    box.addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&e.keyCode!==229){e.preventDefault();submit();}});
    drawDraft();load();timer=setInterval(load,pollMs);
    return {focus(){if(valid())box.focus();},dispose(){disposed=true;sequence++;clearInterval(timer);unsubscribe();}};
  };
}
