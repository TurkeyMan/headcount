// Finite gate checks for portable cleanup and non-discovered/manual opt-in fixture behavior.
import assert from 'node:assert/strict';
import {readdirSync,mkdtempSync,rmSync} from 'node:fs';
import * as path from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {isOwnedFixtureHome} from './fixtures/owned-temp.ts';
import {discoverBackendTests} from '../src/landing-test-plan.ts';
for(const [paths,temp] of [[path.posix,'/tmp'],[path.win32,'C:\\Temp']] as const){
  assert.equal(isOwnedFixtureHome(paths.join(temp,'t130-filters-own'),temp,'t130-filters-',paths),true);
  for(const candidate of [temp,paths.join(temp,'unowned'),paths.join(temp,'t130-filters-own','nested'),paths.join(temp,'..','elsewhere','t130-filters-own')])
    assert.equal(isOwnedFixtureHome(candidate,temp,'t130-filters-',paths),false,candidate);
}
const cwd=path.resolve(import.meta.dirname,'..');
const discovered=discoverBackendTests(cwd);
assert.ok(!discovered.includes('ticket-filters-fixture.ts'));
assert.ok(discovered.includes('ticket-filters-http.ts')&&discovered.includes('ticket-filters-fixtures.ts'));
const home=mkdtempSync(path.join(tmpdir(),'t130-fixture-check-'));
try{
  const output=execFileSync(process.execPath,['--disable-warning=ExperimentalWarning',path.join(cwd,'test/fixtures/ticket-filters.ts')],{
    cwd,env:{...process.env,HARNESS_HOME:path.join(home,'unused')},timeout:10000,encoding:'utf8'});
  assert.match(output,/pass --serve/);assert.ok(!output.includes('"stage":"ready"'));
  assert.deepEqual(readdirSync(home),[],'default manual invocation must create no fixture home/DB/listener');
}finally{assert.ok(isOwnedFixtureHome(home,tmpdir(),'t130-fixture-check-'));rmSync(home,{recursive:true,force:true});}
// Exercise the real model and actual ordinary entry through a finite root-discovered suite.
await import(new URL('./ticket-filters.test.mjs',import.meta.url).href);
await import(new URL('./ticket-filters-entry.mjs',import.meta.url).href);
console.log('PASS portable POSIX/Windows cleanup boundaries, actual gate discovery, finite no-serve invocation and model/current-entry regressions');
