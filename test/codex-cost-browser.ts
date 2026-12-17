// Throwaway browser fixture only; starts no host or provider runtime.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.HARNESS_HOME = mkdtempSync(join(tmpdir(), 't90-browser-'));
const { Harness } = await import('../src/harness.ts');
const { startWeb } = await import('./fixtures/web-authenticated.ts');
const h = new Harness();
h.definePosition({ slug: 'manager', title: 'Manager', can_manage: true });
h.hire({ handle: 'tester', kind: 'human', position: 'manager' });
h.hire({ handle: 'observer', kind: 'human', position: 'manager' });
const by = h.staff('tester').id;
const ticket = h.createTicket({ title: 'Codex estimate fixture', brief: 'Synthetic token data only', by });
const conversation = h.openConversation({ by, members: ['observer'], title: 'Estimate allocation fixture', message: 'Synthetic' });
const mk = (handle: string, rows: {model: string | null; spend: object}[]) => {
  h.hire({ handle, kind: 'agent', position: 'manager' });
  const sid = h.queuePrompt(h.staff(handle).id, 'fixture', { ticket_id: ticket });
  for (const row of rows) {
    h.db.run("UPDATE sessions SET runtime='codex',model=? WHERE id=?", row.model, sid);
    h.recordTurn(h.session(sid), { cost_usd: null, tokens_in: 1000000, cache_read: 2000000, tokens_out: 100000, cache_write: 0, ...row.spend }, [conversation]);
  }
  h.db.run("UPDATE sessions SET status='idle',sdk_session_id='fixture',prompt=NULL,turns=? WHERE id=?", rows.length, sid);
};
mk('priced', [{model:'gpt-6.1-sol',spend:{}}]);
mk('mixed', [{model:'gpt-6.1-sol',spend:{}}, {model:'gpt-6-astra',spend:{cache_write:10000}}, {model:'unknown-model',spend:{}}, {model:'gpt-6.1-sol',spend:{cost_usd:1.23}}]);
mk('unknown', [{model:'unknown-model',spend:{}}]);
mk('missing', [{model:'gpt-6.1-sol',spend:{tokens_in:null,cache_read:null,tokens_out:null,cache_write:null}}]);
startWeb(h, {me:'tester',port:4890});
console.log(JSON.stringify({home: process.env.HARNESS_HOME,ticket,conversation,url:'http://127.0.0.1:4890/#/team/priced/session'}));
