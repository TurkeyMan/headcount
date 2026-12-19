import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkCandidate } from '../src/landing-git.ts';
import { backendNpmScript, directNpmTests } from '../src/landing-test-plan.ts';

const suite = (file: string) => `node --disable-warning=ExperimentalWarning test/${file}.ts`;
const scripts = {
  test: `${suite('smoke')} && npm run test:db-startup && ${suite('landings')}`,
  'test:db-startup': suite('db-startup'),
};

assert.deepEqual(directNpmTests(scripts), ['smoke.ts', 'db-startup.ts', 'landings.ts']);
for (const hook of ['pretest', 'posttest', 'pretest:db-startup', 'posttest:db-startup'])
  assert.equal(directNpmTests({ ...scripts, [hook]: suite('other') }), undefined);

for (const test of [
  `${suite('smoke')} && ${suite('smoke')}`,
  `${suite('smoke')} --with-options`,
  `${suite('smoke')} || ${suite('alternate')}`,
  `${suite('smoke')} && npm run test:missing`,
  suite('../outside'),
  'node --test',
])
  assert.equal(directNpmTests({ ...scripts, test }), undefined);

assert.equal(directNpmTests({ ...scripts, 'test:db-startup': `${suite('db-startup')} && ${suite('other')}` }), undefined);
assert.equal(directNpmTests(undefined), undefined);
console.log('PASS landing test plan only folds equivalent direct commands');

const fixture = mkdtempSync(join(tmpdir(), 'landing-runner-'));
try {
  const checkout = join(fixture, 'checkout');
  const scratch = join(fixture, 'scratch');
  for (const directory of ['tools', 'test', 'fixture-tsc/bin']) {
    mkdirSync(join(checkout, directory), { recursive: true });
  }
  mkdirSync(scratch);
  const manifest = { name: 'landing-runner-fixture', version: '1.0.0', type: 'module',
    scripts: { test: backendNpmScript }, devDependencies: { typescript: 'file:fixture-tsc' } };
  writeFileSync(join(checkout, 'package.json'), JSON.stringify(manifest));
  writeFileSync(join(checkout, 'package-lock.json'), JSON.stringify({
    name: manifest.name, version: manifest.version, lockfileVersion: 3,
    packages: {
      '': { name: manifest.name, version: manifest.version, devDependencies: manifest.devDependencies },
      'node_modules/typescript': { resolved: 'fixture-tsc', link: true },
      'fixture-tsc': { name: 'typescript', version: '1.0.0' },
    },
  }));
  writeFileSync(join(checkout, 'fixture-tsc/package.json'), '{"name":"typescript","version":"1.0.0"}');
  writeFileSync(join(checkout, 'fixture-tsc/bin/tsc'), '');
  writeFileSync(join(checkout, 'test/smoke.ts'), "console.log('independently discovered smoke')");
  const logs: string[] = [];
  const runner = join(checkout, 'tools/run-tests.ts');
  const verify = (dir: string) => checkCandidate(checkout, dir, line => logs.push(line));

  writeFileSync(runner, "console.error('broken candidate test runner'); process.exit(7);");
  await assert.rejects(verify(scratch), /npm test failed \(7\)[\s\S]*broken candidate test runner/);
  assert.ok(logs.includes('broken candidate test runner'), 'the gate executed the candidate runner');

  writeFileSync(runner, "console.log('candidate runner returned without running tests');");
  const fallback = join(fixture, 'fallback');
  mkdirSync(fallback);
  await verify(fallback);
  assert.ok(logs.includes('candidate runner returned without running tests'));
  assert.ok(logs.some(line => line.startsWith('Passed test/smoke.ts')), 'changed runner cannot suppress landing discovery');
} finally {
  rmSync(fixture, { recursive: true, force: true, maxRetries: 5 });
}
console.log('PASS landing exercises the candidate npm runner and retains independent discovery when it changes');
