// Read-only request index. Request answering belongs to the shared guarded renderer.
export const countLabel = n => Number.isInteger(n) && n >= 0 ? (n >= 50 ? '50+' : String(n)) : 'Unknown';
const knownScope = (scope, origin) => Boolean(scope && origin?.id && scope.companyId === origin.id &&
  typeof scope.recipient === 'string' && scope.recipient.trim() !== '' &&
  typeof scope.companyName === 'string' && scope.companyName.trim() !== '');
export function createAttention({ context, adapter, onChange = () => {}, onCounts = () => {}, onOutcome = () => {} }) {
  let origin = Object.freeze({ ...context }), epoch = 0, sequence = 0, disposed = false, suspended = false, abort;
  let state = { requests: null, alerts: null, unreadAlerts: null, scope: null, error: null, reading: false };
  const snapshot = () => structuredClone({ context: origin, ...state });
  const emit = () => { onChange(snapshot()); onCounts({ requests: state.requests?.length ?? null, unreadAlerts: state.unreadAlerts }); };
  const current = (e, s) => !disposed && !suspended && e === epoch && s === sequence;
  async function refresh() {
    if (disposed || suspended || !origin.id) return;
    abort?.abort(); abort = new AbortController();
    const e = epoch, s = ++sequence, captured = origin;
    try {
      const data = await adapter.read(captured, abort.signal);
      if (!current(e, s)) return;
      state = { ...state, requests: Array.isArray(data.requests) ? data.requests.filter(r => r.status === 'open') : null,
        alerts: Array.isArray(data.alerts) ? data.alerts : null,
        scope: knownScope(data.scope, captured) ? Object.freeze({ ...data.scope }) : null,
        unreadAlerts: Number.isInteger(data.unreadAlerts) && data.unreadAlerts >= 0 ? data.unreadAlerts : null, error: null };
    } catch (error) {
      if (!current(e, s)) return;
      // Failed reads are unknown, never a reassuring zero or actionable stale data.
      state = { ...state, requests: null, alerts: null, unreadAlerts: null, scope: null, error: String(error.message || error) };
    }
    if (current(e, s)) emit();
  }
  async function markAllRead() {
    if (disposed || suspended || state.reading || state.alerts === null || !knownScope(state.scope, origin)) return;
    const captured = origin, displayedScope = Object.freeze({ ...state.scope });
    state.reading = true; emit();
    // Accepted writes are not cancelled with reads, navigation or disposal.
    let outcome;
    try { await adapter.markAllRead(captured, displayedScope); outcome = { context: captured, scope: displayedScope, ok: true, message: `All alerts marked read for ${displayedScope.recipient} in ${displayedScope.companyName}` }; }
    catch (error) { outcome = { context: captured, scope: displayedScope, ok: false, message: String(error.message || error) }; }
    // A failed outcome renderer must not reclassify an accepted write as a failure.
    try { onOutcome(outcome); } catch {}
    if (!disposed && captured === origin) { state.reading = false; emit(); await refresh(); }
  }
  function invalidate() { epoch++; sequence++; abort?.abort(); }
  emit();
  return { snapshot, refresh, markAllRead,
    setContext(next) { if (disposed) return; invalidate(); origin = Object.freeze({ ...next }); state = { requests: null, alerts: null, unreadAlerts: null, scope: null, error: null, reading: false }; emit(); return refresh(); },
    suspend() { suspended = true; invalidate(); },
    resume() { if (disposed) return; suspended = false; return refresh(); },
    dispose() { disposed = true; invalidate(); }
  };
}

// Explicitly bound current-home compatibility only. This is not company routing.
export function createSingleHomeAttentionAdapter({ context, readState, readInbox, markAllRead }) {
  if (!context?.id) throw Error('Explicit current-home context required');
  const bound = Object.freeze({ ...context }), id = bound.id;
  const check = origin => { if (origin?.id !== id) throw Error('Attention adapter is bound to another home'); };
  const scopeFor = state => typeof state.me === 'string' && state.me.trim() ?
    { recipient: state.me.startsWith('@') ? state.me : '@' + state.me, companyId: id, companyName: bound.name } : null;
  return {
    async read(origin, signal) {
      check(origin);
      const [state, alerts] = await Promise.all([readState(signal), readInbox(signal)]);
      return { requests: state.decisions, unreadAlerts: state.unread, scope: scopeFor(state),
        alerts: Array.isArray(alerts) ? alerts.map(row => ({ ...row,
          // Collaboration routes only through the recipient-scoped event origin, never opener text.
          origins: row.type === 'collaboration.requested' ?
            (row.origin?.type === 'conversation' && Number.isSafeInteger(row.origin.id) && row.origin.id > 0 ? [`C-${row.origin.id}`] : []) :
            [...new Set((row.body || '').match(/(?:\b[CDTS]-\d+\b|@[a-z0-9_-]+|\bkb:[a-z0-9-]+)/g) || [])]
        })) : null };
    },
    async markAllRead(origin, displayedScope) {
      check(origin);
      // Current /state identity is checked at invocation, not inferred from old DOM.
      // Server still fixes and authorizes the actor for its current-home operation.
      const actual = scopeFor(await readState());
      if (!knownScope(displayedScope, origin) || !knownScope(actual, origin) ||
        actual.recipient !== displayedScope.recipient || actual.companyName !== displayedScope.companyName)
        throw Error('Alert scope changed or is unavailable; refresh before marking read');
      return markAllRead(origin, displayedScope);
    }
  };
}

const scopeLabels = {
  session: 'This session',
  role: 'This role',
  project: 'This project',
  company: 'Everyone in this company',
};

export function mountConnectorApproval({ element, request, origin, isCurrent, answer, reportOutcome }) {
  const doc = element.ownerDocument;
  const node = (tag, text) => { const el = doc.createElement(tag); el.textContent = text; return el; };
  const action = request.action;
  const detail = node('section', '');
  const options = doc.createElement('select');
  options.setAttribute('aria-label', 'Approval scope');
  const addOption = (value, label) => {
    const option = node('option', label); option.value = value; options.append(option);
  };
  addOption('', 'This action only');
  for (const scope of request.scopes ?? []) if (Object.hasOwn(scopeLabels, scope)) addOption(scope, scopeLabels[scope]);
  const status = node('p', ''); status.setAttribute('role', 'status');
  const allow = node('button', 'Allow'), deny = node('button', 'Deny');
  allow.type = deny.type = 'button';
  let busy = false, disposed = false, answered = false;
  const lock = () => { options.disabled = allow.disabled = deny.disabled = disposed || busy || answered; };
  async function submit(decision) {
    if (disposed || busy || answered || !isCurrent()) return;
    const scope = decision === 'allow' ? options.value || undefined : undefined;
    busy = true; lock(); status.textContent = 'Submitting decision…';
    let outcome;
    try {
      const result = await answer(Object.freeze({ company: origin.id, id: request.id, decision, scope }));
      if (!result) throw Error('Decision unavailable. The request may have expired.');
      answered = true;
      outcome = { context: origin, ok: true, message: decision === 'allow' ? 'Action approved.' : 'Action denied.' };
    } catch (error) {
      outcome = { context: origin, ok: false, message: String(error.message || error) };
    }
    busy = false;
    if (!disposed && isCurrent()) { status.textContent = outcome.message; lock(); }
    reportOutcome(outcome);
  }
  allow.addEventListener('click', () => { void submit('allow'); });
  deny.addEventListener('click', () => { void submit('deny'); });
  detail.append(node('h3', 'GitHub connector approval'),
    node('p', [request.asker, request.ticket, request.question].filter(Boolean).join(' · ')),
    node('p', request.reason || ''));
  const args = node('pre', JSON.stringify(action.arguments, null, 2));
  args.className = 'attention-action-arguments'; detail.append(args);
  if (request.scopes?.length) detail.append(node('p', 'A saved approval applies when the same connector account, action, and arguments match.'));
  detail.append(options, allow, deny, status);
  element.append(detail);
  return { dispose() { disposed = true; lock(); detail.remove(); } };
}

export function mountAttention({ host, context, adapter, openOrigin, onCounts, onOutcome, mountRequest, answerConnectorApproval, pollMs = 3000 }) {
  const doc = host.ownerDocument;
  const node = (tag, text, cls) => { const n = doc.createElement(tag); if (text) n.textContent = text; if (cls) n.className = cls; return n; };
  const root = node('section', '', 'attention'); root.setAttribute('aria-label', 'Attention');
  const title = node('h1', 'Attention'), counts = node('p'), status = node('p');
  const requestTitle = node('h2', 'Decisions and help'), requests = node('div'), alertTitle = node('h2', 'Alerts');
  const scope = node('p');
  const mark = node('button', 'Mark all alerts read'); mark.type = 'button';
  const alerts = node('div'), emptyRequests = node('p'), emptyAlerts = node('p'), detailHost = node('div'), requestRows = new Map(), alertRows = new Map();
  let selectedId = null, detail = null, latest, previousContext, detailEpoch = 0, active = true;
  function clearDetail() { detailEpoch++; detail?.dispose(); detail = null; selectedId = null; detailHost.replaceChildren(); }
  function selectRequest(id) {
    clearDetail(); const request = latest?.requests?.find(r => r.id === id);
    const mount = request?.kind === 'connector-approval'
      ? (answerConnectorApproval ? options => mountConnectorApproval({ ...options, answer: answerConnectorApproval }) : null)
      : mountRequest;
    if (!request || !mount) return;
    selectedId = id; const captured = Object.freeze({ ...latest.context }), generation = detailEpoch;
    detail = mount({ element: detailHost, request: structuredClone(request), origin: captured,
      isCurrent: () => active && generation === detailEpoch && selectedId === id && latest?.context.id === captured.id,
      reportOutcome: onOutcome || (() => {}) });
  }
  root.append(title, counts, status, requestTitle, emptyRequests, requests, detailHost, alertTitle, scope, mark, emptyAlerts, alerts); host.append(root);
  function reconcile(container, cache, rows, kind, ctx) {
    const keep = new Set();
    for (const row of rows || []) {
      const key = String(row.id); keep.add(key);
      let item = cache.get(key);
      if (!item) {
        const element = node('article', '', 'attention-row'), label = node('p'), detail = node('p'), links = node('div');
        element.append(label, detail, links); item = { element, label, detail, links, signature: null }; cache.set(key, item); container.append(element);
      }
      item.label.textContent = kind === 'request' ? `${row.kind === 'connector-approval' ? 'Approval' : row.kind === 'assistance' ? 'Help' : 'Decision'} · ${row.id} · ${row.question}` : [row.type, row.created_at, row.urgent ? 'urgent' : null, row.read ? 'read' : 'unread'].filter(Boolean).join(' · ');
      item.detail.textContent = kind === 'request' ? [row.asker, row.working_on, row.context].filter(Boolean).join(' · ') : row.body;
      const refs = kind === 'request' ? (row.kind === 'connector-approval' ? [row.ticket] : [row.side_chat, row.ticket, row.id]).filter(Boolean) : (row.origins || []);
      const signature = JSON.stringify([ctx, refs]);
      if (signature !== item.signature) {
        item.signature = signature; item.links.replaceChildren();
        for (const ref of [...new Set(refs)]) {
          const link = node('button', `Open ${ref}`); link.type = 'button';
          const captured = Object.freeze({ ...ctx }); link.addEventListener('click', () => openOrigin({ context: captured, ref })); item.links.append(link);
        }
        if (kind === 'request' && (row.kind === 'connector-approval' ? answerConnectorApproval : mountRequest)) { const button = node('button', row.kind === 'connector-approval' ? 'Review action' : `View ${row.id}`); button.type = 'button'; button.addEventListener('click', () => selectRequest(row.id)); item.links.append(button); }
      }
    }
    for (const [key, item] of cache) if (!keep.has(key)) { item.element.remove(); cache.delete(key); }
    container.hidden = rows === null;
  }
  const controller = createAttention({ context, adapter, onCounts, onOutcome, onChange(s) {
    latest = s;
    const identity = JSON.stringify(s.context);
    if (previousContext !== identity) { clearDetail(); requests.replaceChildren(); alerts.replaceChildren(); requestRows.clear(); alertRows.clear(); previousContext = identity; }
    counts.textContent = `${s.context.name || s.context.id || 'Company unavailable'} · ${countLabel(s.requests?.length)} open requests · ${countLabel(s.unreadAlerts)} unread alerts`;
    status.textContent = s.error ? `Attention unavailable: ${s.error}` : s.requests === null || s.alerts === null ? 'Some Attention data is unavailable.' : 'Counts show 50+ when the source reaches its limit. Alerts show the latest available notices.';
    reconcile(requests, requestRows, s.requests, 'request', s.context); reconcile(alerts, alertRows, s.alerts, 'alert', s.context);
    emptyRequests.textContent = s.requests?.length === 0 ? 'No open requests.' : '';
    emptyAlerts.textContent = s.alerts?.length === 0 ? 'No alerts in the available list.' : '';
    if (selectedId) { const request = s.requests?.find(r => r.id === selectedId); if (request) detail?.update?.(structuredClone(request)); else clearDetail(); }
    const hasScope = knownScope(s.scope, s.context);
    mark.textContent = hasScope ? `Mark all alerts read for ${s.scope.recipient} in ${s.scope.companyName}` : 'Mark all alerts read (scope unavailable)';
    scope.textContent = hasScope ? `This affects every unread alert for ${s.scope.recipient} in ${s.scope.companyName}, including alerts outside this list. It does not resolve pending requests.` : 'Recipient or company scope is unavailable. Alerts cannot be marked read until both are known. Pending requests are unaffected.';
    mark.disabled = s.reading || s.alerts === null || !hasScope;
  } });
  mark.addEventListener('click', () => controller.markAllRead());
  const timer = setInterval(() => controller.refresh(), pollMs); controller.refresh();
  return { ...controller,
    suspend() { active = false; controller.suspend(); detail?.suspend?.(); },
    resume() { active = true; detail?.resume?.(); return controller.resume(); },
    dispose() { clearInterval(timer); clearDetail(); controller.dispose(); root.remove(); }
  };
}
