// T-103 standalone no-build ticket view. Preparation composition: T6/T62/T84.
// Context is routing, never authorization. The injected API/tool adapter must bind it.
import { codeRefFor, createRefLabels, linkPaths, renderMarkdown, retitleTicket } from './markdown.js';
import { linkPrRefs, withPrContext } from './pr-ref.js';
function el(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'class') e.className = v; else if (k === 'value') e.value = v ?? ''; else if (k === 'checked') e.checked = !!v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (v === true) e.setAttribute(k, ''); else if (v !== false && v != null) e.setAttribute(k, v);
  }
  for (const k of kids.flat(Infinity)) if (k != null && k !== false) e.append(k.nodeType ? k : document.createTextNode(String(k)));
  return e;
}
const when = iso => { const d = new Date(iso), today = new Date().toDateString() === d.toDateString();
  return (today ? '' : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' ') + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }); };
const list = s => s.split(',').map(x => x.trim()).filter(Boolean);
/** T-41: spend (sum of ledger turns) as a compact chip: cost, then tokens. The tooltip says what is counted and what is missing. */
const tok = n => n == null ? '?' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n);
// Exact reviewed T90 helpers from aafd86179908cdac205e16b9f9408a881562fab1.
// Expansion belongs to a view/company instance, keyed by the estimate scope.
function createSpendRenderer(expandedEstimates) {
const usd = n => '$' + n.toFixed(n < 1 ? 4 : 2);
function estimateLine(e) {
  if (!e || !e.turns) return null;
  const label = `API-equivalent estimate — partial: ${e.usd == null ? 'unavailable' : usd(e.usd)} · ${e.covered_turns}/${e.turns} Codex turns with priced components · writes excluded`;
  return el('details', { class: 'apiestimate', style: 'font-size:12px;white-space:normal;overflow-wrap:anywhere', title: e.assumptions,
    open: expandedEstimates.has(e.scope), ontoggle: event => { if (event.target.open) expandedEstimates.add(e.scope); else expandedEstimates.delete(e.scope); } },
    el('summary', { style: 'cursor:pointer' }, label),
    el('div', {}, `${e.assumptions} Rate version: ${e.rate_version}. ${e.unsupported_turns} unsupported-model turns; ${e.missing_token_turns} supported-model turns with missing token fields. ${e.omitted_write_tokens} reported write tokens omitted (zero may mean unreported).`),
    e.models.map(m => el('div', {}, `${m.model || 'Unknown model'}: ${m.turns} turns; ${m.usd == null ? 'unavailable' : usd(m.usd)}. `,
      m.rates ? el('a', { href: m.source, target: '_blank', rel: 'noopener' }, `Source: USD/M input ${m.rates.input}, cache read ${m.rates.cached_input}, output ${m.rates.output}`) : 'No verified rate.')),
    el('a', { href: e.subscription_source, target: '_blank', rel: 'noopener' }, 'Subscription allowance and API billing are separate'));
}
function spendChip(sp, what) {
  if (!sp || !sp.turns) return el('span', { class: 'chip spend', title: `No turns recorded for this ${what} yet. Spend is counted from the ledger, per finished turn.` }, el('b', {}, 'spend'), '—');
  const priced = sp.turns - sp.unpriced, counted = sp.turns - sp.uncounted;
  const cost = priced ? usd(sp.cost_usd) + ' reported' : 'reported cost unknown';
  const tokens = counted ? `${tok(sp.tokens_in)} in · ${tok(sp.tokens_out)} out · ${tok((sp.cache_read || 0) + (sp.cache_write || 0))} cache` : '';
  const tip = [`${sp.estimate ? '≈ ' : ''}${sp.turns} turn${sp.turns === 1 ? '' : 's'} charged to this ${what}.`,
    sp.estimate ? 'Estimate: each turn woken by this conversation is split evenly among the conversations it handled.' : '',
    counted ? `Tokens: ${sp.tokens_in} input, ${sp.tokens_out} output, ${sp.cache_read} cache read, ${sp.cache_write} cache write.` : '',
    sp.unpriced ? `${sp.unpriced} turn(s) reported no cost (Codex reports tokens only).` : '', sp.uncounted ? `${sp.uncounted} turn(s) reported no tokens.` : ''].filter(Boolean).join('\n');
  return el('span', {}, el('span', { class: 'chip spend', title: tip }, el('b', {}, sp.estimate ? 'spend ≈' : 'spend'), [cost, tokens].filter(Boolean).join(' · ')), estimateLine(sp.api_estimate));
}
return spendChip;
}
const hrefFor = ref => ref[0] === '@' ? '#/team/' + ref.slice(1) : /^D-\d+$/.test(ref) ? '#/decisions' : ref.startsWith('T-') ? '#/tickets/' + ref : ref.startsWith('C-') ? '#/conversations/' + ref.replace(':', '/message/') : '#/kb/' + ref.slice(3);   // C-n:m is one post
/** Text with T-12, C-5, kb:slug, @handle, pull requests and filesystem paths turned into links. `labels` (long-form text
 *  only) fills in ticket titles and an agent's session as they arrive from the server. */
function linkify(text, labels) { return linkPaths(text, run => linkRefs(run, labels)); }
function linkRefs(text, labels) {
  const frag = document.createDocumentFragment(); let last = 0;
  for (const m of String(text).matchAll(/\b(T-\d+|C-\d+|kb:[a-z0-9-]+)|(?<![\w.])@[a-z0-9][a-z0-9_-]*/g)) {
    const ref = m[0], label = labels && /^[T@]/.test(ref) && !/\w/.test(text[m.index + ref.length] || '') ? labels.get(ref) : undefined;
    const link = el('a', { href: hrefFor(ref) }, ref);
    if (label) fillRef(link, ref, label);
    else if (label === undefined && labels && /^[T@]/.test(ref)) labels.track(ref, link, (a, l) => fillRef(a, ref, l));
    frag.append(linkPrRefs(text.slice(last, m.index)), link); last = m.index + ref.length;
  }
  frag.append(linkPrRefs(text.slice(last))); return frag;
}
/** A ticket gets its title and short label; an agent with a session opens it. */
function fillRef(link, ref, label) {
  if (ref[0] === 'T') retitleTicket(link, ref, label);
  else if (label.session) link.href = `#/team/${ref.slice(1)}/session`;
}

const ITEM_KINDS = [['scope','Scope'],['risk','Risks'],['consideration','Considerations'],['check','Checklist']];
const statusChip = s => el('span', {class: 'st ' + s}, s.replaceAll('_', ' '));
const field = (label, control) => el('label', {}, label, control);
const refChip = (ref, kids, tip) => el(/^(T-\d+|C-\d+|kb:|@)/.test(ref) ? 'a' : 'span',
  {class:'chip',href:/^(T-\d+|C-\d+|kb:|@)/.test(ref) ? hrefFor(ref) : null,title:tip},kids ?? ref);
const tChip = (t, cap) => refChip(t.ref, [cap ? cap + ' ' : '', t.ref, ' ', t.short || t.title, ' ', statusChip(t.status)]);
const metaChip = (cap, ref) => refChip(ref, [cap + ' ',ref]);

export function ticketRow(t, selected = false, href = hrefFor(t.ref)) {
  return el('a', {class:'ticket-row' + (selected ? ' selected' : ''),href,'aria-current':selected ? 'page' : null},
    el('div', {class:'ticket-row-id'}, t.ref, ' ', statusChip(t.status),
      t.priority === 'urgent' || t.priority === 'high' ? el('span', {class:'priority'}, t.priority) : null),
    el('div', {class:'ticket-row-title'}, t.title),
    el('div', {class:'muted'}, [t.assignee || 'unassigned',t.kind !== 'task' ? t.kind : '',t.assignee_paused ? 'assignee paused' : ''].filter(Boolean).join(' · ')),
    t.now ? el('div', {class:'ticket-row-now'}, t.now) : null);
}

function makeEditors({tool, route, go, trackDialog}) {
// Code reference editors live outside polled ticket DOM so typed values and errors survive refreshes.
function editCodeRef(t, r) {
  const fields = {}, error = el('div', { class: 'err', role: 'alert' });
  const specs = [['repo_url', 'Repository URL (HTTPS)'], ['local_path', 'Local checkout path'], ['branch', 'Branch / full ref'],
    ['base_ref', 'Landing / base ref'], ['pr_url', 'PR URL (HTTPS)'], ['title', 'Title']];
  const dialog = el('dialog', { class: 'ticket-editor', 'aria-label': (r ? 'Edit' : 'Add') + ' code reference · ' + t.ref });
  const close = () => { dialog.close(); dialog.remove(); };
  const form = el('form', {}, el('h2', {}, `${r ? 'Edit' : 'Add'} code reference · ${t.ref}`),
    specs.map(([key, label]) => { fields[key] = el('input', { value: r?.[key] || '', style: 'width:100%' }); return field(label, fields[key]); }),
    error);
  const cancel = el('button', { type: 'button', onclick: close }, 'Cancel');
  const save = el('button', { type: 'submit' }, 'Save');
  const remove = r ? el('button', { type: 'button', onclick: () => submit(true) }, 'Remove reference') : null;
  let busy = false;
  const submit = async deleting => {
    if (busy) return; busy = true;
    for (const b of [save, cancel, remove].filter(Boolean)) b.disabled = true;
    error.textContent = '';
    try {
      const args = { ticket: t.ref, ...(r ? { reference: r.id, version: r.version } : {}) };
      if (!deleting) for (const [key, input] of Object.entries(fields)) args[key] = input.value.trim() || null;
      await tool(deleting ? 'code_ref_remove' : r ? 'code_ref_update' : 'code_ref_add', args);
      close(); await route();
    } catch (e) { error.textContent = e.message; }
    finally { busy = false; for (const b of [save, cancel, remove].filter(Boolean)) b.disabled = false; }
  };
  form.addEventListener('submit', e => { e.preventDefault(); submit(false); });
  dialog.addEventListener('cancel', e => { e.preventDefault(); if (!busy) close(); });
  form.append(el('div', { class: 'actions' }, save, cancel, remove));
  dialog.append(form); trackDialog(dialog); document.body.append(dialog); dialog.showModal();
}
function codeReferenceRow(t) {
  if (!t.code_refs?.length && !t.can_edit_code_refs) return null;
  const safeUrl = v => { try { const u = new URL(v); return u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash ? u.href : null; } catch { return null; } };
  const external = (url, label) => el(safeUrl(url) ? 'a' : 'span', { href: safeUrl(url), target: '_blank', rel: 'noopener noreferrer' }, label);
  return el('div', { class: 'code-refs', style: 'margin:10px 0;overflow-wrap:anywhere;min-width:0' },
    (t.code_refs || []).map(r => el('div', { style: 'margin-bottom:5px;min-width:0' },
      el('span', { title: 'Declared pointer; not verified review or merge evidence' }, '[',
        r.branch ? external(r.branch_url, r.branch) : null, r.branch && r.pr_url ? ' - ' : null,
        r.pr_url ? external(r.pr_url, r.pr_label) : null, ']'),
      ' ', el('span', { class: 'muted' }, r.repo_url ? external(r.repo_url, r.repo_url) : r.local_path),
      t.can_edit_code_refs ? [' ', el('button', { class: 'link', onclick: () => editCodeRef(t, r) }, 'Edit')] : null,
      el('details', {}, el('summary', { class: 'muted' }, 'Source details'),
        el('div', {}, `Reference ${r.id} v${r.version} · declared pointer`),
        ['repo_url', 'local_path', 'branch', 'base_ref', 'pr_url', 'title'].filter(k => r[k]).map(k => el('div', {}, `${k.replaceAll('_', ' ')}: ${r[k]}`))))),
    t.can_edit_code_refs ? el('button', { class: 'link', onclick: () => editCodeRef(t) }, 'Add code reference') : null);
}
// Editors live outside the polled detail pane so a refresh cannot erase unfinished input.
function ticketForm(title, specs, save, submit = 'Save') {
  const controls = {}, error = el('div', { role: 'alert', style: 'color:var(--bad);white-space:pre-wrap' });
  const dialog = el('dialog', { class: 'ticket-editor', 'aria-label': title });
  const form = el('form', { onsubmit: async e => {
    e.preventDefault(); button.disabled = true; error.textContent = '';
    try { await save(Object.fromEntries(Object.entries(controls).map(([k, c]) => [k, c.value]))); dialog.close(); }
    catch (e) { error.textContent = e.message; } finally { button.disabled = false; }
  } }, el('h1', {}, title));
  for (const [key, label, value, options] of specs) {
    const opts = options || {}, c = opts.choices
      ? el('select', {}, opts.choices.map(x => el('option', { value: x }, x.replaceAll('_', ' '))))
      : el(opts.multi ? 'textarea' : 'input', { type: 'text', rows: opts.multi ? 3 : null, maxlength: opts.max, required: opts.required });
    c.value = value ?? ''; c.name = key; controls[key] = c;
    form.append(el('label', {}, label, c));
  }
  const button = el('button', { type: 'submit', class: 'primary' }, submit);
  form.append(error, el('div', { class: 'ticket-actions' }, button, el('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel')));
  dialog.append(form); trackDialog(dialog); document.body.append(dialog);
  const leave = () => dialog.close(); addEventListener('hashchange', leave);
  dialog.addEventListener('close', () => { removeEventListener('hashchange', leave); dialog.remove(); }, { once: true });
  dialog.showModal(); return dialog;
}
const ticketActions = (...kids) => el('div', { class: 'ticket-actions' }, kids);
function editTicket(t) {
  const fresh = !t, values = t || { kind: 'task', priority: 'normal' };
  const fields = [['title', 'Title', values.title, { required: true, max: 160 }], ['label', 'Short label', values.label, { max: 24 }],
    ['kind', 'Kind', values.kind, { choices: ['task', 'epic', 'issue'] }], ['priority', 'Priority', values.priority, { choices: ['low', 'normal', 'high', 'urgent'] }],
    ['brief', 'Brief', values.brief, { multi: true }], ['assignee', 'Assignee handle (blank for unassigned)', values.assignee], ['owner', 'Owner handle (defaults to you)', values.owner],
    ['project', 'Project (P:slug)', values.project], ['due_at', 'Due date (YYYY-MM-DD)', values.due_at], ['tags', 'Tags (comma separated)', values.tags?.join(', ')]];
  if (fresh || t.can_edit_code_refs) fields.push(['issue_url', 'GitHub issue URL', t?.forge_issue?.issue_url, { max: 280 }]);
  if (fresh) for (const [k, cap] of ITEM_KINDS) fields.push([k, cap + ' (one item per line)', '', { multi: true }]);
  else fields.push(['status', 'Status', t.status, { choices: ['backlog', 'open', 'in_progress', 'blocked', 'review', 'done', 'cancelled', ...(t.status === 'signed_off' ? ['signed_off'] : [])] }],
    ['now', 'Now', t.now, { max: 160 }], ['result', 'Result', t.result, { multi: true }]);
  ticketForm(fresh ? 'New ticket' : 'Edit ' + t.ref, fields, async v => {
    const args = fresh ? {} : { ticket: t.ref };
    for (const [k] of fields) {
      if (ITEM_KINDS.some(([kind]) => kind === k)) continue;
      const old = k === 'tags' ? (values.tags || []).join(', ') : (k === 'issue_url' ? t?.forge_issue?.issue_url : values[k]) ?? '';
      if (!fresh && v[k] === old) continue;
      if (fresh && !v[k].trim()) continue;
      if ((k === 'owner' || k === 'project') && !v[k].trim()) throw new Error(k + ' cannot be cleared.');
      args[k] = k === 'tags' ? list(v[k]) : v[k];
    }
    if (fresh) args.items = ITEM_KINDS.flatMap(([kind]) => v[kind].split('\n').map(text => text.trim()).filter(Boolean).map(text => ({ kind, text })));
    const result = await tool(fresh ? 'ticket_create' : 'ticket_update', args);
    if (fresh) { const ref = /^T-\d+/.exec(result)?.[0]; if (ref) go(ref); else await route(); }
    else await route();
  }, fresh ? 'Create ticket' : 'Save changes');
}
function editTicketItem(t, i) {
  const fields = i ? [['text', 'Item', i.text, { required: true, max: 160 }],
    ['state', 'State', i.state, { choices: ['open', 'done', 'struck'] }], ['outcome', 'Outcome / proof / why struck', i.outcome, { max: 160 }]]
    : [['kind', 'Kind', 'scope', { choices: ITEM_KINDS.map(([k]) => k) }], ['text', 'Item', '', { required: true, max: 160 }]];
  fields.push(['reason', 'Reason for this change', '', { required: true, max: 160 }]);
  ticketForm(i ? `Edit #${i.id}` : 'Add item to ' + t.ref, fields, async v => {
    if (!v.text.trim() || !v.reason.trim()) throw new Error('Item and reason are required.');
    if (i && (v.state === 'struck' || (v.state === 'done' && i.kind === 'check')) && !v.outcome.trim()) throw new Error('Give an outcome: proof for a check, or why it was struck.');
    await tool(i ? 'item_set' : 'item_add', { ...v, ...(i ? { item: i.id } : { on: t.ref }) }); await route();
  });
}
function signOffTicket(t) {
  ticketForm('Mark ' + t.ref + ' complete', [['result', 'Result', t.result, { multi: true }]], async v => {
    await tool('ticket_update', { ticket: t.ref, status: 'done', result: v.result }); await route();
  }, 'Mark complete');
}

  return {editTicket,editTicketItem,signOffTicket,editCodeRef,codeReferenceRow};
}

/** api(path,{context,signal}) and tool(name,args,{context}) must use the captured
 * context rather than a mutable global. reportOutcome lives outside this view.
 * No company is inferred; stable companyId is required even for the current home. */
export function createTicketsView({sidebarHost,detailHost,context,api,tool,reportOutcome,onNavigate,pollMs=4000}) {
  if (!sidebarHost || !detailHost || !api || !tool || !reportOutcome) throw new Error('Ticket hosts, adapters and external outcome store are required.');
  const validateContext = c => {
    if (!c || typeof c.companyId !== 'string' || !c.companyId) throw new Error('Stable companyId required');
    return Object.freeze({...c});
  };
  let currentContext=validateContext(context), epoch=0, sequence=0, read=null, timer=null, suspended=false, disposed=false;
  const states=new Map(), dialogs=new Set();
  const stateFor = () => {
    const key=currentContext.companyId;
    if (!states.has(key)) states.set(key,{ticketId:null,includeClosed:false,query:'',disclosures:{},list:[],ticket:null,renderSpend:createSpendRenderer(new Set())});
    return states.get(key);
  };
  // Long-form text fills in ticket titles and agent sessions from the server, once per company.
  const labelsByCompany = new Map();
  const refLabels = () => {
    const bound = currentContext.companyId;
    if (!labelsByCompany.has(bound)) labelsByCompany.set(bound, createRefLabels(refs => {
      if (disposed || currentContext.companyId !== bound) throw new Error('Obsolete company read');
      return api('ref-labels?refs=' + encodeURIComponent(refs.join(',')), {context: Object.freeze({...currentContext, ticketId: stateFor().ticketId, epoch})});
    }));
    return labelsByCompany.get(bound);
  };
  const mdLink = run => linkify(run, refLabels());
  const md = (text, compact = false) => renderMarkdown(text, { inline: mdLink, codeRef: codeRefFor(mdLink), refHref: hrefFor, compact });
  const routeOf = state => Object.freeze({ticketId:state.ticketId,includeClosed:state.includeClosed});
  const snapshot = () => Object.freeze({companyId:currentContext.companyId,...routeOf(stateFor()),query:stateFor().query,suspended});
  const originFor = () => Object.freeze({...currentContext,ticketId:stateFor().ticketId,epoch});
  const isOrigin = origin => !disposed && !suspended && epoch===origin.epoch && currentContext.companyId===origin.companyId;
  const closeDialogs = () => { for (const d of [...dialogs]) { if (d.open) d.close(); d.remove(); dialogs.delete(d); } };
  const stop = () => { epoch++; sequence++; read?.abort(); read=null; clearTimeout(timer); timer=null; closeDialogs(); };
  const trackDialog = dialog => {
    dialogs.add(dialog);
    dialog.addEventListener('close',()=>{dialogs.delete(dialog);dialog.remove();},{once:true});
  };
  const go = (id, includeClosed=stateFor().includeClosed) => {
    navigate({ticketId:id,includeClosed});
    onNavigate?.(routeOf(stateFor()),currentContext);
  };
  const editorFor = () => {
    const origin=originFor();
    return makeEditors({trackDialog,
      go: id => {if(isOrigin(origin)) go(id);},
      route: async () => {if(isOrigin(origin)) await refresh();},
      tool: async (name,args) => {
        // Never attach a read AbortSignal to an accepted write.
        try {
          const result=await tool(name,args,{context:origin});
          reportOutcome(Object.freeze({origin,tool:name,ticket:args.ticket || args.on || origin.ticketId,status:'success',result}));
          return result;
        } catch(error) {
          reportOutcome(Object.freeze({origin,tool:name,ticket:args.ticket || args.on || origin.ticketId,status:'error',error:String(error.message || error)}));
          throw error;
        }
      }
    });
  };
  const action = (label, fn) => el('button',{type:'button',onclick:fn},label);
  function disclosure(state,key,label,...content) {
    const node=el('details',{class:'ticket-disclosure',open:!!state.disclosures[key]},el('summary',{'data-focus-key':'details-'+key},label),...content);
    node.addEventListener('toggle',()=>{ if(node.isConnected) state.disclosures[key]=node.open; });
    return node;
  }
  function preserveFocus(host, render) {
    const active=document.activeElement;
    const key=host.contains(active) ? active.getAttribute('data-focus-key') : null;
    const top=host.scrollTop;
    render(); host.scrollTop=top;
    if(key) [...host.querySelectorAll('[data-focus-key]')].find(n=>n.getAttribute('data-focus-key')===key)?.focus({preventScroll:true});
  }
  function renderSidebar() {
    const state=stateFor(), query=state.query.toLowerCase();
    const rows=state.list.filter(t=>!query || [t.ref,t.title,t.label,t.assignee,t.status].filter(Boolean).join(' ').toLowerCase().includes(query));
    const search=el('input',{type:'search',value:state.query,placeholder:'Filter tickets','aria-label':'Filter tickets','data-focus-key':'filter',oninput:e=>{
      const start=e.target.selectionStart,end=e.target.selectionEnd;
      state.query=e.target.value; renderSidebar(); const input=sidebarHost.querySelector('input');input.focus();input.setSelectionRange(start,end);
    }});
    const closed=el('input',{type:'checkbox',checked:state.includeClosed,onchange:e=>go(state.ticketId,e.target.checked),'data-focus-key':'closed'});
    const list=el('div',{class:'ticket-list'},rows.map(t=>{
      const row=ticketRow(t,t.ref===state.ticketId,`#/tickets/${t.ref}${state.includeClosed?'/all':''}`);
      row.dataset.focusKey=t.ref;
      row.addEventListener('click',e=>{if(!e.ctrlKey&&!e.metaKey&&!e.shiftKey&&!e.altKey&&e.button===0){e.preventDefault();go(t.ref);}});
      return row;
    }),rows.length?null:el('p',{class:'ticket-empty'},state.query?'No matching tickets.':state.includeClosed?'No tickets.':'No open tickets.'));
    preserveFocus(sidebarHost,()=>sidebarHost.replaceChildren(el('div',{class:'tickets-sidebar'},
      el('div',{class:'ticket-toolbar'},el('strong',{},'Tickets'),action('New ticket',()=>editorFor().editTicket())),
      search,el('label',{class:'closed-filter'},closed,' Include closed'),el('div',{class:'muted','aria-live':'polite'},`${rows.length} tickets`),list)));
  }
  function renderDetail(t) {
    const state=stateFor(), editors=editorFor(), ui=state.disclosures[t.ref] ||= {};
    const ticketState={disclosures:ui};
    const canEdit=t.can_edit_ticket!==false, canItems=t.can_edit_items!==false;
    const allItems=t.items || [], evidence=t.command_results || [];
    const itemRow=i=>el('div',{class:'ticket-item '+i.state,id:`ticket-item-${i.id}`},
      el('div',{class:'ticket-item-text'},el('span',{class:'item-state'},i.state),' ',el('span',{class:'muted'},'#'+i.id),' ',linkify(i.text),
        i.sub ? [' → ',tChip(i.sub),i.sub.assignee?' '+i.sub.assignee:''] : null,
        evidence.filter(r=>r.item_id===i.id).map(r=>el('button',{class:'link',type:'button',onclick:()=>{
          const row=detailHost.querySelector(`#command-result-${r.id}`);if(row){row.open=true;row.scrollIntoView({block:'nearest'});row.querySelector('summary').focus();}
        }},`R-${r.id}`))),
      i.outcome?el('div',{class:'ticket-outcome'},md(i.outcome,true)):null,
      canItems?el('button',{class:'link',type:'button','data-focus-key':'item-'+i.id,'aria-label':'Edit item #'+i.id,onclick:()=>editorFor().editTicketItem(t,i)},'Edit'):null);
    const groups=ITEM_KINDS.map(([kind,label])=>{
      const items=allItems.filter(i=>i.kind===kind),open=items.filter(i=>i.state==='open'),history=items.filter(i=>i.state!=='open');
      if(!items.length)return null;
      return el('section',{class:'ticket-items','aria-label':label},el('h2',{},label,el('span',{class:'muted'},` · ${items.filter(i=>i.state==='done').length}/${items.filter(i=>i.state!=='struck').length}`)),
        open.map(itemRow),history.length?disclosure(ticketState,'history-'+kind,`${history.length} completed / struck`,history.map(itemRow)):null);
    });
    const refs=[t.depends_on?.length?el('div',{},'Depends on: ',t.depends_on.map(d=>tChip(d))):null,
      t.parent?el('div',{},'Under: ',tChip(t.parent)):null,t.origin?el('div',{},'Found in: ',tChip(t.origin)):null,
      t.links?.length?el('div',{},'Linked: ',t.links.map(l=>refChip(l.ref,[l.ref,' ',l.title||'',l.note?' · '+l.note:'']))):null,
      t.workdirs?.length?el('div',{},'Workdirs: ',t.workdirs.map(w=>el('code',{},w,' '))):null];
    const metadata=disclosure(ticketState,'metadata','Ticket details',
      el('div',{class:'ticket-metadata'},t.label?el('div',{},'Label: ',t.label):null,el('div',{},'Kind: ',t.kind),
        t.owner?metaChip('Owner',t.owner):null,el('div',{},'Priority: ',t.priority),
        t.project?el('div',{},t.project,t.milestone?' · '+t.milestone:''):null,
        t.due_at?el('div',{},'Due: ',t.due_at.slice(0,10)):null,(t.tags||[]).map(tag=>el('span',{},'#'+tag+' ')),state.renderSpend(t.spend,'ticket')),refs);
    const results=evidence.length?el('section',{class:'ticket-evidence'},el('h2',{},`Command results · ${evidence.length}`),evidence.map(r=>{
      const row=disclosure(ticketState,'evidence-'+r.id,`R-${r.id} · exit ${r.exit_code} · ${r.command}${r.item_id?' · proves #'+r.item_id:''}`,
        el('div',{class:'muted'},`${r.by}${r.session_id?' / S-'+r.session_id:''} / ${r.started_at} to ${r.ended_at}`),
        el('div',{},'cwd: ',el('code',{},r.cwd)),r.note?el('p',{},r.note):null,
        el('div',{},`${r.retained_bytes} bytes retained of ${r.original_bytes}`, ' ',el('a',{href:`/api/command-result/${r.id}/log`,download:`R-${r.id}.txt`},'Download log')),
        el('pre',{},r.tail),r.screenshot_mime?el('a',{href:`/api/command-result/${r.id}/screenshot`,target:'_blank',rel:'noopener noreferrer'},el('img',{src:`/api/command-result/${r.id}/screenshot`,alt:`R-${r.id} screenshot`,loading:'lazy'})):null);
      row.id=`command-result-${r.id}`;row.classList.add('command-result');return row;
    })):null;
    const log=t.log?.total?disclosure(ticketState,'log',`Log · ${t.log.total} entries${t.log.total>t.log.entries.length?', latest '+t.log.entries.length+' shown':''}, newest first`,
      [...t.log.entries].reverse().map(l=>el('div',{class:'ticket-log-row'},when(l.at),' ',refChip(l.by),' ',linkify(l.body)))):null;
    const sourceRefs=editors.codeReferenceRow(t);
    sourceRefs?.querySelectorAll('details').forEach((node,i)=>{node.open=!!ui['source-'+i];node.addEventListener('toggle',()=>{if(node.isConnected)ui['source-'+i]=node.open;});});
    const detail=el('article',{class:'ticket-detail'},el('header',{},
      el('div',{class:'ticket-identity'},t.ref,' ',statusChip(t.status),t.kind!=='task'?' · '+t.kind:'',['high','urgent'].includes(t.priority)?' · '+t.priority:'',
        t.assignee_paused?el('span',{class:'pausedtag'},'assignee paused'):null),el('h1',{},t.title),
      el('div',{class:'ticket-assignee'},t.assignee?refChip(t.assignee):'unassigned',t.due_at?' · due '+t.due_at.slice(0,10):''),
      t.now?el('div',{class:'ticket-now'},el('span',{class:'muted'},'Now '),linkify(t.now)):null,
      t.result?el('div',{class:'ticket-result'},el('strong',{},'Result '),md(t.result,true)):null,
      t.sign_off?el('section',{class:'ticket-review'},el('h3',{},'Signed off'),
        el('p',{},[t.sign_off.by,t.sign_off.mode==='author'?'Independent review skipped':'Independent approval',t.sign_off.reason].filter(Boolean).join(' · ')),
        ...(t.sign_off.heads||[]).map(h=>el('p',{},el('a',{href:h.pr},h.pr),el('code',{},' '+h.head)))):null,
      t.review?el('section',{class:'ticket-review'},el('h3',{},`Review round ${t.review.round}${t.review.superseded?' · superseded':''}`),md(t.review.outcome)):null,
      t.forge_issue ? el('div', {}, 'GitHub issue ', el('a', { href: t.forge_issue.issue_url, target: '_blank',
      rel: 'noopener noreferrer' }, t.forge_issue.issue_url.replace('https://github.com/', '').replace('/issues/', '#'))) : null,
      sourceRefs,
      el('div',{class:'ticket-actions'},canEdit?action('Edit ticket',()=>editorFor().editTicket(t)):null,
        canItems?action('Add item',()=>editorFor().editTicketItem(t)):null,
        t.can_sign_off!==false&&canEdit&&!['done','cancelled'].includes(t.status)?action('Mark complete',()=>editorFor().signOffTicket(t)):null)),
      groups,
      t.brief?.trim()?disclosure(ticketState,'brief','Brief',el('div',{class:'ticket-brief'},md(t.brief.trim()))):null,metadata,results,log);
    // Native disclosure state and keyboard focus survive data-driven polling replacements.
    detail.querySelectorAll('.apiestimate > summary').forEach(node=>node.dataset.focusKey='api-estimate');
    detail.querySelectorAll('summary').forEach((node,i)=>{if(!node.dataset.focusKey)node.dataset.focusKey='source-summary-'+i;});
    detail.querySelectorAll('header button').forEach((node,i)=>node.dataset.focusKey='action-'+i);
    preserveFocus(detailHost,()=>detailHost.replaceChildren(detail));
  }
  function errorNode(error,retry) {return el('div',{class:'ticket-error',role:'alert'},String(error.message||error),' ',action('Retry',retry));}
  async function refresh() {
    if(disposed||suspended)return;
    const origin=originFor(), state=stateFor(), seq=++sequence;
    read?.abort(); const controller=new AbortController(); read=controller;
    const valid=()=>isOrigin(origin)&&seq===sequence;
    const opts={context:origin,signal:controller.signal};
    const requests=[Promise.resolve().then(()=>api('tickets'+(state.includeClosed?'?all=1':''),opts)),state.ticketId?Promise.resolve().then(()=>api('ticket/'+state.ticketId,opts)):Promise.resolve(null)];
    const [listResult,detailResult]=await Promise.allSettled(requests);
    if(!valid())return;
    if(listResult.status==='fulfilled') {
      const changed=JSON.stringify(listResult.value)!==JSON.stringify(state.list);state.list=listResult.value;
      if(changed||!sidebarHost.querySelector('.tickets-sidebar'))renderSidebar();
      sidebarHost.querySelector('.ticket-error')?.remove();
    } else {sidebarHost.querySelector('.ticket-error')?.remove();sidebarHost.append(errorNode(listResult.reason,refresh));}
    if(detailResult.status==='fulfilled') {
      const next=detailResult.value,changed=JSON.stringify(next)!==JSON.stringify(state.ticket);state.ticket=next;
      if(next) {if(changed||!detailHost.querySelector('.ticket-detail'))withPrContext(next,()=>renderDetail(next));else detailHost.querySelector('.ticket-error')?.remove();}
      else detailHost.replaceChildren(el('p',{class:'ticket-empty'},'Pick a ticket.'));
    } else {detailHost.querySelector('.ticket-error')?.remove();detailHost.append(errorNode(detailResult.reason,refresh));}
    clearTimeout(timer);timer=setTimeout(refresh,pollMs);
  }
  function navigate({ticketId=null,includeClosed=stateFor().includeClosed}={}) {
    if(disposed)return Promise.resolve();
    stop();const state=stateFor();state.ticketId=ticketId;state.includeClosed=!!includeClosed;state.ticket=null;
    detailHost.replaceChildren(el('p',{class:'ticket-empty'},ticketId?'Loading ticket…':'Pick a ticket.'));
    renderSidebar();return refresh();
  }
  function setContext(next) {
    stop();currentContext=validateContext(next);
    // Old-company hidden DOM is cleared before any new-company request starts.
    sidebarHost.replaceChildren();detailHost.replaceChildren();
    stateFor().ticket=null;renderSidebar();return refresh();
  }
  function suspend(){if(disposed)return;stop();suspended=true;}
  function resume(){if(disposed)return Promise.resolve();suspended=false;return refresh();}
  const hashLeave=()=>closeDialogs();addEventListener('hashchange',hashLeave);
  function dispose(){if(disposed)return;stop();disposed=true;removeEventListener('hashchange',hashLeave);sidebarHost.replaceChildren();detailHost.replaceChildren();}
  renderSidebar();
  return {navigate,setContext,suspend,resume,snapshot,dispose,refresh};
}
