// Cross-slice HTTP/record regression only. No Host, provider or process/native launch.
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtempSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { CompanyContext } from '../src/company.ts';
import { DB } from '../src/db.ts';
import { Harness } from '../src/harness.ts';
import { recordsFor } from '../src/records.ts';
import { startWeb } from './fixtures/web-authenticated.ts';

const root = realpathSync.native(mkdtempSync(join(process.cwd(), '..', '.t92-current-head-')));
const fixtures: { h: Harness; worker: string; session: number; company: string }[] = [];
const port = () => new Promise<number>((resolve, reject) => {
  const probe = createServer(); probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const address = probe.address(); assert.ok(address && typeof address !== 'string');
    probe.close(() => resolve(address.port));
  });
});
try {
  for (const company of ['alpha', 'beta']) {
    const home = join(root, company); mkdirSync(home);
    const h = new Harness(new DB(new CompanyContext(home, company)));
    h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
    h.definePosition({ slug: 'worker', title: 'Worker', kind: 'worker', reports_to: 'manager', worker_models: ['gpt-6.1-sol'] });
    const operator = h.hire({ handle: 'operator', kind: 'human', position: 'manager' });
    const account = h.defineAccount({ name: 'fixture', provider: 'codex', kind: 'default' });
    h.setAccountUsage(account.id, { ok: true, checked_at: new Date().toISOString(), models: [{ id: 'gpt-6.1-sol' }],
      windows: [{ key: 'test', label: 'test', used_pct: 20, duration_ms: 3600_000,
        resets_at: new Date(Date.now() + 3600_000).toISOString() }] });
    const ticket = h.createTicket({ by: operator.id, title: `Synthetic ${company}` });
    const worker = h.spawnWorker({ by: operator.id, position: 'worker', ticket_id: ticket });
    const session = h.activeSession(h.staff(worker.worker).id)!;
    h.db.run('UPDATE sessions SET home_dir=? WHERE id=?', join(home, 'homes', `S-${session.id}`), session.id);
    recordsFor(h.context).appendClaude(session.id, `fixture-${company}`, [{ type: 'user', uuid: `fixture-${company}`,
      message: { role: 'user', content: `Record ${company}` } }]);
    h.recordTurn(session, { cost_usd: null, tokens_in: 1000000, cache_read: 2000000, tokens_out: 100000, cache_write: 0 }, []);
    fixtures.push({ h, session: session.id, worker: worker.worker.replace(/^@/, ''), company });
  }
  assert.equal(fixtures[0].session, fixtures[1].session);
  for (const { h, session, worker, company } of fixtures) {
    const web = startWeb(h, { me: 'operator', port: await port() });
    try {
      const get = async (path: string) => { const response = await fetch(web.url + '/api/' + path); assert.equal(response.status, 200); return response.json(); };
      const staff = await get('staff/' + worker), row = await get('session/S-' + session);
      const { home, progress, ...summary } = row;
      assert.equal(home, join(root, company, 'homes', `S-${session}`));
      assert.equal(progress, null, 'queued session has no live progress');
      assert.deepEqual(summary, staff.sessions.find((s: any) => s.id === row.id));
      assert.equal(row.selection.account_id, h.session(session).account_id);
      assert.equal(row.selection.model, 'gpt-6.1-sol'); assert.equal(row.model, row.selection.model);
      assert.equal(row.cache.cache_read, 2000000); assert.equal(row.cache.scope, 'turn aggregate');
      assert.equal(row.resumable, 'not_started'); assert.equal(row.spend.cost_usd, null);
      assert.equal(row.spend.api_estimate.usd, 3.2); assert.ok(row.record_bytes > 0);
      assert.ok((await get('model-options')).models.some((m: any) => m.id === row.model));
      const record = JSON.stringify(await get(`session/S-${session}/record`));
      assert.ok(record.includes(`Record ${company}`));
      assert.ok(!record.includes(`Record ${company === 'alpha' ? 'beta' : 'alpha'}`));
      console.log(`PASS ${company}: selected tuple + shared sessionRow/cache/estimate + model picker catalogue + company record boundary`);
    } finally { await web.close(); }
  }
  console.log(`PASS current-head composition two-home HTTP regression; retained ${root}`);
} finally { for (const { h } of fixtures) h.db.raw.close(); }
