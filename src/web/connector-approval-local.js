import { mountAttention } from './attention.js';

const host = document.querySelector('main');
const form = document.querySelector('form');
const capability = form.elements.namedItem('capability');
const status = document.querySelector('[role=status]');
const endpoint = '/api/connector-approvals';
let view;
const node = (tag, text) => { const part = document.createElement(tag); part.textContent = text; return part; };

form.addEventListener('submit', async event => {
  event.preventDefault();
  view?.dispose();
  host.replaceChildren();
  const token = capability.value.trim();
  capability.value = '';
  const connect = form.querySelector('button');
  connect.disabled = true;
  async function request(path = '', body, signal) {
    const response = await fetch(endpoint + path, {
      method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store', signal,
      headers: { 'X-Headcount-Connector-Capability': token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Connector approval request failed');
    return result;
  }

  let connected = false;
  try {
    const initial = await request();
    const grantArea = node('section', '');
    grantArea.className = 'attention';
    const grantTitle = node('h2', 'Standing grants');
    const grantRows = node('div', '');
    grantArea.append(grantTitle, grantRows);
    host.append(grantArea);
    let shown;
    function showGrants(grants) {
      const rows = grants.filter(grant => !grant.revoked_at && (grant.expires_at === null || grant.expires_at > Date.now()));
      const signature = JSON.stringify(rows);
      if (signature === shown) return;
      shown = signature;
      grantRows.replaceChildren();
      if (!rows.length) grantRows.append(node('p', 'No active grants.'));
      for (const grant of rows) {
        const action = JSON.parse(grant.action);
        const row = node('article', '');
        row.className = 'attention-row';
        const scope = { session: 'Session', role: 'Role', project: 'Project', company: 'Company-wide' }[grant.scope];
        const label = node('h3', scope + (grant.target ? ' ' + grant.target : '') + ' · ' + action.arguments.repository_full_name);
        const details = node('details', '');
        const args = node('pre', JSON.stringify(action.arguments, null, 2));
        args.className = 'attention-action-arguments';
        details.append(node('summary', 'Exact action arguments'), args);
        const expiry = node('p', grant.expires_at === null ? 'No expiry set' : 'Expires ' + new Date(grant.expires_at).toLocaleString());
        const expire = node('button', 'Expire in one hour');
        const revoke = node('button', 'Revoke');
        async function change(operation) {
          expire.disabled = revoke.disabled = true;
          try {
            await request('/grants', { id: grant.id, operation, ...(operation === 'expiry' ? { expiresAt: Date.now() + 3_600_000 } : {}) });
            status.textContent = operation === 'expiry' ? 'Grant expiry updated.' : 'Grant revoked.';
            await view.refresh();
          } catch (error) {
            status.textContent = error.message;
            expire.disabled = revoke.disabled = false;
          }
        }
        expire.addEventListener('click', () => { void change('expiry'); });
        revoke.addEventListener('click', () => { void change('revoke'); });
        row.append(label, expiry, details, expire, revoke);
        grantRows.append(row);
      }
    }
    showGrants(initial.grants);
    view = mountAttention({ host, context: { id: initial.company, name: initial.company }, openOrigin: ({ ref }) => {
      if (/^T-[1-9][0-9]*$/.test(ref)) location.href = '/#' + ref;
    }, adapter: {
      async read(_origin, signal) {
        const state = await request('', undefined, signal);
        if (!signal.aborted) showGrants(state.grants);
        return { requests: state.approvals, alerts: null, unreadAlerts: null };
      },
    }, answerConnectorApproval: async ({ id, decision, scope }) => (await request('/decision', { id, decision, scope })).ok,
    onOutcome: outcome => {
      status.textContent = outcome.message;
      if (outcome.ok) void view.refresh();
    } });
    connected = true;
    status.textContent = 'Local operator capability accepted.';
  } catch (error) {
    status.textContent = error.message;
  } finally {
    connect.disabled = connected;
  }
});
