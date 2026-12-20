// Standalone T-91 diagnostic. Run only on an execution surface permitting Node children.
// Four synchronized same-home opens, then two distinct-home controls; existing migrated
// and legacy-column fixtures. All subprocesses/data belong to this test, never a host.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CompanyContext } from '../src/company.ts';
import { DB } from '../src/db.ts';

const root = mkdtempSync(join(tmpdir(), 'harness-open-'));
const rounds = Number(process.argv[2] ?? 5);
assert.ok(Number.isInteger(rounds) && rounds > 0 && rounds <= 50);
const cwd = resolve(import.meta.dirname, '..');
const childCode = `
  const {CompanyContext}=await import('./src/company.ts');
  const {DB}=await import('./src/db.ts');
  console.log('READY');
  process.stdin.once('data',()=>{
    try {
      const db=new DB(new CompanyContext(process.env.HARNESS_HOME));
      const check=db.get('PRAGMA quick_check');
      const migrated=[['staff','model'],['positions','worker_models'],['sessions','active_prompt'],['sessions','switch_json'],['notices','claimed_session']]
        .every(([table,column])=>db.all('PRAGMA table_info('+table+')').some(c=>c.name===column));
      db.raw.close();
      console.log(JSON.stringify({ok:true,check,migrated}));
    } catch(e) { console.log(JSON.stringify({ok:false,error:e.message,code:e.code,stack:e.stack}));process.exitCode=1; }
    process.stdin.destroy();
  });`;
const reports: unknown[] = [];
let failures = 0;
try {
  for (const legacy of [false, true]) for (let round = 0; round < rounds; round++) {
    for (const mode of ['same', 'distinct'] as const) {
      const count = mode === 'same' ? 4 : 2;
      const contexts = Array.from({ length: mode === 'same' ? 1 : count }, (_, i) => new CompanyContext(join(root, `${legacy}-${round}-${mode}-${i}`)));
      for (const context of contexts) {
        const db = new DB(context);
        if (legacy) db.raw.exec(`ALTER TABLE staff DROP COLUMN model;
          ALTER TABLE positions DROP COLUMN worker_models; ALTER TABLE sessions DROP COLUMN active_prompt;
          DROP INDEX sessions_record_handover; ALTER TABLE sessions DROP COLUMN switch_json; ALTER TABLE notices DROP COLUMN claimed_session;`);
        db.raw.close();
      }
      const workers = Array.from({ length: count }, (_, i) => {
        const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', childCode],
          { cwd, env: contexts[mode === 'same' ? 0 : i].childEnv(process.env), stdio: ['pipe', 'pipe', 'pipe'] });
        let output = '', errors = '', settled = false;
        let readyResolve!: () => void;
        const ready = new Promise<void>(r => { readyResolve = r; });
        const done = new Promise<{ code: number | null; output: string; errors: string }>(resolve => {
          const timer = setTimeout(() => { errors += 'Timed out after 15s'; child.kill(); readyResolve(); }, 15_000);
          const finish = (code: number | null) => {
            if (settled) return;
            settled = true; clearTimeout(timer); readyResolve(); resolve({ code, output, errors });
          };
          child.stdout.on('data', b => { output += String(b); if (output.includes('READY\n')) readyResolve(); });
          child.stderr.on('data', b => { errors += String(b); });
          child.once('error', e => { errors += e.message; finish(null); });
          child.once('close', finish);
        });
        child.stdin.on('error', () => {});
        return { child, ready, done };
      });
      await Promise.all(workers.map(w => w.ready));
      workers.forEach(w => { if (!w.child.killed && w.child.stdin.writable) w.child.stdin.end('go\n'); });
      const results = await Promise.all(workers.map(w => w.done));
      for (const result of results) {
        const last = result.output.trim().split('\n').at(-1);
        let valid = false;
        try { const v = JSON.parse(last ?? ''); valid = v.ok && v.migrated && Object.values(v.check).includes('ok'); } catch { /* report exact failure */ }
        if (result.code !== 0 || !valid) failures++;
      }
      const report = { legacy, round, mode, results };
      reports.push(report);
      console.log(JSON.stringify(report));
      // A launch denial is a stop condition; do not retry or try the other mode.
      if (results.some(r => r.code === null)) throw new Error('Child launch/exit unavailable; see diagnostic above. No retry.');
    }
  }
  assert.equal(failures, 0, `${failures} concurrent constructor failures; T-91/T-92 gate remains open`);
  console.log(`PASS ${reports.length} disposable constructor groups`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
