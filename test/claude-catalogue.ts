import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ModelInfo } from '@anthropic-ai/claude-agent-sdk';
import { disposableHome } from './fixtures/disposable-home.ts';

const home = disposableHome('harness-claude-catalogue-');
process.env.HARNESS_HOME = home;
for (const key of ['HARNESS_COMPANY', 'HARNESS_SESSION', 'HARNESS_TOKEN']) delete process.env[key];
const { DB } = await import('../src/db.ts');
const { Harness } = await import('../src/harness.ts');
const { Host } = await import('../src/host.ts');
const { claudeCatalogue } = await import('../src/accounts.ts');

// Trimmed from a no-prompt supportedModels() read on Claude Code 2.1.357.
const all = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const advertised = [
  { value: 'default', resolvedModel: 'claude-opus-5-6', displayName: 'Default (recommended)', description: 'Opus 5.6 · Most capable', supportedEffortLevels: [...all] },
  { value: 'opus', resolvedModel: 'claude-opus-5-6', displayName: 'Opus 5.6', description: '', supportedEffortLevels: [...all] },
  { value: 'claude-opus-5-5', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: '', supportedEffortLevels: [...all] },
  { value: 'sonnet', resolvedModel: 'claude-sonnet-5-6', displayName: 'Sonnet 5.6', description: '', supportedEffortLevels: [...all] },
  { value: 'claude-sonnet-5-5', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', description: '', supportedEffortLevels: [...all] },
  { value: 'claude-haiku-4-5-20251001', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', description: '' },
  { value: 'claude-opus-4-6', resolvedModel: 'claude-opus-4-6', displayName: 'Opus 4.6', description: '', supportedEffortLevels: ['low', 'medium', 'high', 'max'] },
] as ModelInfo[];

try {
  const catalogue = claudeCatalogue(advertised);
  assert.equal(catalogue.default_model, 'claude-opus-5-6', 'the default entry names the model it resolves to');
  assert.deepEqual(catalogue.models.map(m => m.id),
    ['claude-opus-5-6', 'claude-opus-5-5', 'claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-haiku-4-5-20251001', 'claude-opus-4-6'],
    'aliases resolve to model IDs, once each');
  assert.deepEqual(catalogue.models.find(m => m.id === 'claude-sonnet-5-6'), { id: 'claude-sonnet-5-6', name: 'Sonnet 5.6', effort_levels: [...all] });
  assert.deepEqual(catalogue.models.find(m => m.id === 'claude-opus-4-6')?.effort_levels, ['low', 'medium', 'high', 'max']);
  assert.equal(catalogue.models.find(m => m.id === 'claude-haiku-4-5-20251001')?.effort_levels, undefined, 'no levels reported, none offered');

  // A seat pinned to Sonnet 5.6 at xhigh dispatches exactly that model and effort.
  const h = new Harness(new DB(join(home, 'h.db')));
  const seen: { model?: string; effort?: string }[] = [];
  const host = new Host(h, { log: () => {}, backends: {
    query: (({ options, prompt }: any) => (async function* () {
      seen.push({ model: options.model, effort: options.effort });
      const input = (await prompt[Symbol.asyncIterator]().next()).value;
      yield { type: 'system', subtype: 'init', model: options.model, session_id: 'native' };
      yield { ...input, isReplay: true };
      yield { type: 'result', subtype: 'success', is_error: false, result: '', user_message_uuids: [input.uuid] };
    })()) as any,
  } });
  try {
    const account = h.defineAccount({ provider: 'claude', name: 'claude' });
    h.setAccountUsage(account.id, { ok: true, checked_at: new Date().toISOString(), windows: [], ...catalogue });
    h.definePosition({ slug: 'worker', title: 'Worker' });
    const worker = h.hire({ handle: 'agent', kind: 'agent', position: 'worker' });
    assert.throws(() => h.setStaff(worker.handle, { account: account.name, model: 'claude-haiku-4-5-20251001', effort: 'high' }), /not reported/);
    h.setStaff(worker.handle, { account: account.name, model: 'claude-sonnet-5-6', effort: 'xhigh' });
    const sid = h.queuePrompt(worker.id, 'Start.');
    await host.runTurn(sid);
    assert.equal(h.session(sid).error, null);
    assert.equal(h.session(sid).model, 'claude-sonnet-5-6');
    assert.deepEqual(seen, [{ model: 'claude-sonnet-5-6', effort: 'xhigh' }]);
  } finally { h.db.raw.close(); }
  console.log('claude-catalogue: ok');
} finally { try { rmSync(home, { recursive: true, force: true }); } catch { /* the OS may still hold the database */ } }
