// Disposable ordinary-KB instance; never starts agents or opens production data.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const home = mkdtempSync(join(tmpdir(), 'harness-t131-'));
process.env.HARNESS_HOME = home;
const { Harness } = await import('../src/harness.ts');
const { startWeb } = await import('../src/web.ts');
const { seedKnowledgeFixture } = await import('./knowledge-fixture-data.ts');
const h = new Harness();
const seed = seedKnowledgeFixture(h);
const port = Number(process.env.T131_PORT || 18931);
const server = startWeb(h, { me: 'tester', port });
if (process.env.T131_MANIFEST) writeFileSync(process.env.T131_MANIFEST, JSON.stringify({ home, port, ...seed }));
console.log('T131 READY ' + JSON.stringify({ home, port, ...seed }));
const close = () => { server.close(); h.db.raw.close(); };
process.on('SIGTERM', close); process.on('SIGINT', close);
