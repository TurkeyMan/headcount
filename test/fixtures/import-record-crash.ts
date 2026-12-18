import './disposable-home.ts';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const { Harness } = await import('../../src/harness.ts');
const { nativeSessionProfile } = await import('../../src/native-session-profile.ts');
const { recordsFor } = await import('../../src/records.ts');

const phase = process.argv[2];
assert.ok(phase === 'before-commit' || phase === 'after-commit');
const h = new Harness();
const account = h.account('codex');
const exec = h.db.raw.exec.bind(h.db.raw);
h.db.raw.exec = (sql: string) => {
  if (sql === 'COMMIT') {
    const session = h.db.get<{ id: number }>('SELECT id FROM sessions WHERE import_fork=?', 'interrupted-fork');
    if (session) {
      assert.ok(existsSync(recordsFor(h.context).recordPath(session.id)));
      if (phase === 'after-commit') exec(sql);
      process.exit(61);
    }
  }
  exec(sql);
};

h.importWorker({ by:h.staff('owner').id, position:'pool', name:'Interrupted worker', handle:'interrupted',
  account:account.name, model:'gpt-fixture', effort:null, source:'interrupted-source',
  profile:nativeSessionProfile(account), cwd:null, fork:{ id:'interrupted-fork', path:join(h.context.home, 'rollout.jsonl') } });
assert.fail('The fixture did not exit at the commit boundary');
