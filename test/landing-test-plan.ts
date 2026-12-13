import assert from 'node:assert/strict';
import { directNpmTests } from '../src/landing-test-plan.ts';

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
