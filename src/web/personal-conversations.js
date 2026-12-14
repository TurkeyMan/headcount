// List-only controller. Pane state, drafts, authorization and company routing belong to callers.
export function installPersonalConversations({ shell, context, adapter, openConversation, pollMs }) {
  const host = shell.sidebarHost.ownerDocument.createElement('div');
  shell.setSidebar('conversations', host);
  return mountPersonalConversations({ host, context, adapter, openConversation, pollMs });
}

// Explicitly bound current-home adapter; multi-company production routing is not supplied here.
export function createHomeConversationAdapter({ homeCompanyId, fetchPage = globalThis.fetch }) {
  if (!homeCompanyId) throw new Error('Explicit current-home company binding required');
  return { async page(origin, query, signal) {
    if (origin.id !== homeCompanyId) throw new Error('Conversation routing is unavailable for this company');
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== '') params.set(key, String(value));
    const response = await fetchPage('/api/conversation-page?' + params, { signal });
    const result = await response.json();
    if (!response.ok || result.ok === false) throw new Error(result.error || 'Conversation read failed');
    return result;
  } };
}

export function mountPersonalConversations({ host, context, adapter, openConversation, pollMs = 5000 }) {
  const doc = host.ownerDocument, states = new Map();
  let origin, state, epoch = 0, disposed = false, suspended = true, pending, pendingKind, timer;
  const node = (tag, text) => { const n = doc.createElement(tag); if (text) n.textContent = text; return n; };
  const root = node('section'); root.className = 'personal-conversations'; root.setAttribute('aria-label', 'Conversations');
  const create = node('a', 'New conversation'); create.href = '#/conversations/new';
  const modes = node('div'), mine = node('button', 'Mine'), discover = node('button', 'Discover');
  modes.className = 'pc-modes'; modes.append(mine, discover);
  const form = node('form'), input = node('input'), search = node('button', 'Search');
  input.type = 'search'; input.maxLength = 200; input.placeholder = 'Search conversations'; input.setAttribute('aria-label', 'Search conversations');
  search.type = 'submit'; form.append(input, search);
  const controls = node('div'), status = node('select'), refresh = node('button', 'Refresh list');
  status.setAttribute('aria-label', 'Conversation status');
  for (const [value, label] of [['', 'All statuses'], ['open', 'Open'], ['concluded', 'Concluded']]) {
    const option = node('option', label); option.value = value; status.append(option);
  }
  controls.append(status, refresh);
  const notice = node('p'), list = node('div'), more = node('button', 'Load older');
  notice.className = 'pc-notice'; notice.setAttribute('role', 'status'); list.className = 'pc-list';
  root.append(create, modes, form, controls, notice, list, more); host.append(root);
  const rows = new Map();
  const currentRows = () => {
    const merged = new Map([...state.older, ...state.recent]);
    return [...merged.values()].sort((a, b) => b.updated_at.localeCompare(a.updated_at) || Number(b.id.slice(2)) - Number(a.id.slice(2)));
  };
  function draw() {
    const focused = doc.activeElement;
    mine.setAttribute('aria-pressed', String(state.mode === 'mine'));
    discover.setAttribute('aria-pressed', String(state.mode === 'discover'));
    input.value = state.input; status.value = state.status;
    const data = currentRows(), present = new Set(data.map(r => r.id));
    for (const [id, row] of rows) if (!present.has(id)) { row.remove(); rows.delete(id); }
    // Reuse row buttons so polling never replaces the focused control.
    let previous = null;
    for (const c of data) {
      let row = rows.get(c.id);
      if (!row) {
        row = node('button'); row.type = 'button'; row.className = 'pc-row';
        row.append(node('strong'), node('span'));
        row.addEventListener('click', () => {
          state.selected = c.id;
          // Keep the selected loaded row reachable when a busy live head pushes it out.
          state.older.set(c.id, currentRows().find(item => item.id === c.id)); draw();
          openConversation({ kind: 'conversation', id: c.id }, Object.freeze({ ...origin, companyId: origin.id }));
        });
        rows.set(c.id, row);
      }
      row.firstChild.textContent = c.title;
      row.lastChild.textContent = `${c.id} · ${c.status} · ${c.messages} msgs · ${(c.members ?? []).join(' ')}${c.tags?.length ? ' · #' + c.tags.join(' #') : ''}`;
      row.title = `Activity ${c.updated_at}`;
      row.setAttribute('aria-current', state.selected === c.id ? 'true' : 'false');
      const expected = previous ? previous.nextSibling : list.firstChild;
      if (expected !== row) list.insertBefore(row, expected);
      previous = row;
    }
    if (focused && list.contains(focused) && doc.activeElement !== focused) focused.focus({ preventScroll: true });
    more.hidden = !state.hasMore; more.disabled = pendingKind === 'older';
    notice.textContent = state.error || (state.mode === 'discover' && !state.query
      ? 'Search to discover conversations, including older and untagged exchanges.'
      : `${data.length} loaded${state.hasMore ? ' · More available' : state.loaded ? ' · End of current results' : ''}. Activity changes can move results between pages.${state.selected && !present.has(state.selected) ? ' Selected conversation remains open.' : ''}`);
  }
  function invalidate() { epoch++; pending?.abort(); pending = null; pendingKind = null; }
  function reset() {
    invalidate(); state.recent.clear(); state.older.clear(); state.cursor = null;
    state.loaded = false; state.hasMore = false; state.error = ''; draw();
    return load('reset');
  }
  async function load(kind = 'recent') {
    if (kind === 'older' && pendingKind === 'recent') invalidate();
    if (disposed || suspended || pending) return;
    if (state.mode === 'discover' && !state.query) { draw(); return; }
    const captured = state, at = epoch, controller = new AbortController(), requestOrigin = Object.freeze({ ...origin });
    pending = controller; pendingKind = kind; draw();
    try {
      const result = await adapter.page(requestOrigin, {
        mode: captured.mode, query: captured.query, status: captured.status,
        cursor: kind === 'older' ? captured.cursor : undefined, limit: 40,
      }, controller.signal);
      if (disposed || suspended || epoch !== at || captured !== state) return;
      if (!Array.isArray(result.rows)) throw new Error('Invalid conversation page');
      if (kind === 'older') for (const row of result.rows) captured.older.set(row.id, row);
      else captured.recent = new Map(result.rows.map(row => [row.id, row]));
      // Live first-page refresh does not replace the user's older-page cursor.
      if (kind !== 'recent' || !captured.loaded) {
        captured.cursor = result.nextCursor; captured.hasMore = result.hasMore;
      }
      captured.loaded = true; captured.error = '';
    } catch (error) {
      if (!disposed && !suspended && at === epoch && captured === state) captured.error = `Conversations could not refresh: ${error.message}. Use Refresh list to retry.`;
    } finally {
      if (at === epoch && captured === state && pending === controller) { pending = null; pendingKind = null; draw(); }
    }
  }
  function choose(mode) { state.input = input.value; state.mode = mode; state.query = state.input.trim(); reset(); }
  mine.onclick = () => choose('mine'); discover.onclick = () => choose('discover');
  input.oninput = () => { state.input = input.value; };
  form.onsubmit = event => { event.preventDefault(); state.query = state.input.trim(); reset(); };
  status.onchange = () => { state.status = status.value; reset(); };
  refresh.onclick = () => reset(); more.onclick = () => load('older');
  function setContext(next) {
    if (!next || typeof next.id !== 'string' || !next.id) throw new Error('Stable company context required');
    invalidate(); origin = Object.freeze({ ...next });
    if (!states.has(next.id)) states.set(next.id, { mode: 'mine', input: '', query: '', status: '', selected: null,
      recent: new Map(), older: new Map(), cursor: null, hasMore: false, loaded: false, error: '' });
    state = states.get(next.id); draw(); if (!suspended) load();
  }
  function suspend() { suspended = true; invalidate(); clearInterval(timer); timer = null; }
  function resume() {
    if (disposed) return; suspended = false; load();
    if (!timer && pollMs > 0) timer = setInterval(() => load(), pollMs);
  }
  function snapshot() {
    return structuredClone({ company: origin.id, mode: state.mode, query: state.query, status: state.status,
      selected: state.selected, rows: currentRows(), hasMore: state.hasMore, cursor: state.cursor, suspended });
  }
  setContext(context); resume();
  function setSelected(id) {
    if (disposed) return;
    id = typeof id === 'string' && /^C-\d+$/.test(id) ? id : null;
    if (id === state.selected) return;
    state.selected = id; draw();
  }
  return { setContext, suspend, resume, snapshot, setSelected, refresh: reset,
    dispose() { if (disposed) return; suspend(); disposed = true; root.remove(); states.clear(); } };
}
