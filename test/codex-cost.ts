import { seedModelCatalog } from './fixtures/model-catalog.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Script } from 'node:vm';
import { codexCostEstimate } from '../src/codex-cost.ts';

const dir = mkdtempSync(join(tmpdir(), 'codex-cost-'));
process.env.HARNESS_HOME = dir;
const { Harness } = await import('../src/harness.ts');
const h = new Harness();
seedModelCatalog(h, 'codex', 'gpt-6.1-sol');
try {
  h.definePosition({ slug: 'coder', title: 'Coder' });
  h.hire({ handle: 'tester', kind: 'human', position: 'coder' });
  h.hire({ handle: 'agent', kind: 'agent', position: 'coder' });
  const ticket = h.createTicket({ title: 'Estimate', brief: 'test', by: h.staff('tester').id });
  const sid = h.queuePrompt(h.staff('agent').id, 'test', { ticket_id: ticket });
  h.db.run("UPDATE sessions SET runtime='codex',model='gpt-6.1-sol' WHERE id=?", sid);
  const turn = (model: string | null, values: object, conversations = [7, 8]) => {
    h.db.run('UPDATE sessions SET model=? WHERE id=?', model, sid);
    h.recordTurn(h.session(sid), { cost_usd: null, tokens_in: 1000000, cache_read: 2000000, tokens_out: 100000, cache_write: 0, ...values }, conversations);
  };
  turn('gpt-6.1-sol', {}); // 2 + .2 + 1 = 3.2 (reads already excluded from tokens_in)
  let sp = h.spendOf('session', sid);
  assert.equal(sp.cost_usd, null);
  assert.equal(sp.api_estimate.usd, 3.2);
  assert.equal(sp.api_estimate.covered_turns, 1);
  turn('gpt-6-astra', { cache_write: 10000 }); // 10 + 2 + 5 = 17; writes omitted
  turn('gpt-6.1-sol', { tokens_in: null, cache_read: null, tokens_out: null, cache_write: null });
  turn('unknown', {});
  turn(null, {});
  turn('gpt-6.1-sol', { cost_usd: 1.23 }); // reported wins, never add its estimate
  turn('gpt-6.1-sol', { tokens_in: 0, cache_read: 0, tokens_out: 0 });
  turn('gpt-6.1-sol', { tokens_in: null, cache_read: 1000000, tokens_out: null }, [7, 8, 9]);
  sp = h.spendOf('session', sid);
  assert.equal(sp.cost_usd, 1.23);
  assert.ok(Math.abs(sp.api_estimate.usd! - 20.3) < 1e-10);
  assert.equal(sp.api_estimate.turns, 7);
  assert.equal(sp.api_estimate.covered_turns, 4);
  assert.equal(sp.api_estimate.unsupported_turns, 2);
  assert.equal(sp.api_estimate.missing_token_turns, 2);
  assert.equal(sp.api_estimate.omitted_write_tokens, 10000);
  const ticketSpend = h.spendOf('ticket', ticket);
  assert.equal(ticketSpend.api_estimate.scope, `ticket-${ticket}`);
  assert.deepEqual({ ...ticketSpend, api_estimate: { ...ticketSpend.api_estimate, scope: sp.api_estimate.scope } }, sp);
  const conv = h.spendOf('conversation', 7);
  assert.equal(conv.cost_usd, 0.615);
  assert.ok(Math.abs(conv.api_estimate.usd! - (20.2 / 2 + .1 / 3)) < 1e-10);
  assert.equal(conv.api_estimate.omitted_write_tokens, 5000);
  assert.equal(h.spendOf('session', 999999).api_estimate.usd, null);
  assert.equal(codexCostEstimate([{ model: 'gpt-6.1-sol', turns: 1, weight: 1, tokens_in: null, tokens_out: null, cache_read: null, cache_write: 10 }]).usd, null);
  assert.equal(codexCostEstimate([{ model: 'gpt-6.1-sol-guess', turns: 1, weight: 1, tokens_in: 10, tokens_out: 10, cache_read: 10, cache_write: 0 }]).usd, null);
  assert.equal(codexCostEstimate([{ model: 'toString', turns: 1, weight: 1, tokens_in: 10, tokens_out: 10, cache_read: 10, cache_write: 0 }]).usd, null);
  assert.equal(h.db.get<{n: number}>('SELECT COUNT(*) n FROM ledger WHERE session_id=? AND cost_usd IS NULL', sid)!.n, 7);
  assert.equal(h.session(sid).cost_usd, 0, 'derived estimate never persists to session cost');
  const html = readFileSync(process.argv.find(arg => arg.startsWith('--html='))?.slice(7) || new URL('../src/web/index.html', import.meta.url), 'utf8');
  const inline = html.match(/<script(?: type="module")?>([\s\S]*?)<\/script>/);
  assert.ok(inline, 'Expected inline classic or module application script');
  new Script(inline[1].replace(/^import .*;\r?$/gm, '')); // Full module syntax checked separately.
  console.log('PASS: cached/uncached input, output, writes omitted, exact/missing models, null/zero/partial counts, mixed reported cost, model changes, conversation weights, unchanged persistence, UI syntax');
} finally { h.db.raw.close(); rmSync(dir, { recursive: true, force: true }); }
