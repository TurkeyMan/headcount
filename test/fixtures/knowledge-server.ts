// Intentionally persistent manual browser fixture. Kept outside root test/*.ts discovery.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const home = mkdtempSync(join(tmpdir(), 'harness-t131-'));
process.env.HARNESS_HOME = home;
const { Harness } = await import('../../src/harness.ts');
const { startWeb } = await import('./web-authenticated.ts');
const { seedKnowledgeFixture } = await import('../knowledge-fixture-data.ts');
const h = new Harness();
const seed = seedKnowledgeFixture(h);
const port = Number(process.env.T131_PORT || 18931);
const manifest = { home, port, ...seed };
const server = startWeb(h, { me: 'tester', port, onListening: () => {
  if (process.env.T131_MANIFEST) writeFileSync(process.env.T131_MANIFEST, JSON.stringify(manifest));
  console.log('T131 READY ' + JSON.stringify(manifest));
  process.send?.(manifest); // Optional lifecycle-test IPC; manual use needs no parent.
} });
const close = async () => { await server.close(); h.db.raw.close(); if (process.connected) process.disconnect?.(); };
process.on('SIGTERM', close); process.on('SIGINT', close);
process.on('message', message => { if (message === 'stop') void close(); });
