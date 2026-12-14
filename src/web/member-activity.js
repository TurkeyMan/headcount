// Read-only renderer. Activity shares the worker Chat destination; it owns no draft or send.
export function mountMemberActivity({host, handle, origin, read, signal, isCurrent = () => true, interval = 2500}) {
  const destination = String(handle), source = origin && typeof origin === 'object' ? Object.freeze({...origin}) : origin;
  const make = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  const href = ref => ref.startsWith('@') ? '#/team/' + ref.slice(1) : ref.startsWith('D-') ? '#/decisions' : ref.startsWith('T-') ? '#/tickets/' + ref : ref.startsWith('C-') ? '#/conversations/' + ref : '#/kb/' + ref.slice(3);
  const linked = (text, refs) => {
    const f = document.createDocumentFragment(), allowed = new Set(refs), matched = new Set(); let last = 0;
    for (const m of String(text).matchAll(/\b(T-\d+|C-\d+|D-\d+|kb:[a-z0-9-]+)\b|(?<![\w.])@[a-z0-9][a-z0-9_-]*/g)) {
      if (!allowed.has(m[0])) continue;
      f.append(text.slice(last, m.index)); const a = make('a', '', m[0]); a.href = href(m[0]); f.append(a); matched.add(m[0]); last = m.index + m[0].length;
    }
    f.append(text.slice(last));
    for(const ref of allowed)if(!matched.has(ref)){const a=make('a','activity-ref',ref);a.href=href(ref);f.append(' ',a);}
    return f;
  };
  const region = make('section', 'member-activity'), heading = make('div', 'activity-heading', 'Activity');
  region.setAttribute('aria-label', 'Worker activity');
  const pin = make('div', 'activity-current'), lines = make('div', 'activity-lines'), note = make('div', 'activity-note');
  lines.tabIndex = 0; lines.setAttribute('aria-label', 'Activity records');
  const controls = make('div', 'activity-controls'), older = make('button', '', 'Older'), latest = make('button', '', 'Latest');
  older.type = latest.type = 'button'; controls.append(latest, older, note);
  region.append(heading, pin, lines, controls); host.append(region);
  let disposed = false, visible = false, epoch = 0, seq = 0, timer, pending, loading = false;
  let before = null, next = null, signature = '', pinSignature = '';
  const valid = (e, s) => !disposed && visible && !signal?.aborted && isCurrent() && epoch === e && seq === s;
  function stop() { epoch++; seq++; clearInterval(timer); pending?.abort(); loading = false; }
  async function load(cursor = before) {
    if (disposed || !visible || signal?.aborted || !isCurrent()) return;
    pending?.abort(); const controller = new AbortController(); pending = controller;
    const e = epoch, s = ++seq; loading = true;
    try {
      const page = await read(source, 'staff/' + encodeURIComponent(destination) + '/activity' + (cursor == null ? '' : '?before=' + cursor), controller.signal);
      if (!valid(e, s)) return;
      if (page.member !== destination) throw new Error('Activity destination changed');
      before = cursor; next = page.older;
      const p = JSON.stringify(page.current);
      if (p !== pinSignature) {
        pinSignature = p; pin.replaceChildren();
        if (page.current) {
          const t = page.current, a = make('a', '', t.ref + ' ' + (t.short || t.title)); a.href = href(t.ref);
          pin.append(a, make('span', 'activity-status', t.status.replaceAll('_', ' ')), make('div', 'activity-now', t.now || 'No current step recorded.'));
        } else pin.append('No current ticket.');
      }
      const sig = JSON.stringify(page.events);
      if (sig !== signature) {
        signature = sig;
        const top = lines.scrollTop;
        lines.replaceChildren(...page.events.map(item => {
          const row = make('div', 'activity-line'), time = make('time', '', new Date(item.at).toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}));
          row.title = item.summary;
          time.dateTime = item.at; time.title = new Date(item.at).toLocaleString();
          const text = make('span', 'activity-text'); text.append(linked(item.summary, item.refs));
          row.append(time, text); return row;
        }));
        if (!page.events.length) lines.append(make('div', 'activity-note', 'No recorded activity yet.'));
        lines.scrollTop = top;
      }
      older.disabled = next == null; latest.hidden = before == null; note.textContent = before == null ? 'Newest first' : 'Earlier activity';
    } catch (error) {
      if (valid(e, s)) note.textContent = 'Activity unavailable. ' + error.message;
    } finally { if (valid(e, s)) loading = false; }
  }
  older.addEventListener('click', () => { if (next != null) { lines.scrollTop = 0; load(next); } });
  latest.addEventListener('click', () => { lines.scrollTop = 0; load(null); });
  function setVisible(show) {
    if (disposed) return;
    const wanted = !!show && !signal?.aborted;
    if (visible === wanted) return;
    stop(); visible = wanted; host.hidden = !wanted;
    if (wanted) { load(); timer = setInterval(() => { if (!loading) load(); }, interval); }
  }
  function dispose() { if (disposed) return; stop(); disposed = true; visible = false; host.hidden = true; signal?.removeEventListener('abort', dispose); region.remove(); }
  signal?.addEventListener('abort', dispose, {once:true});
  host.hidden = true;
  if (signal?.aborted) dispose(); else setVisible(true);
  return {setVisible, dispose};
}
