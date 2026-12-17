// Pull request shorthand rules: naked only for a single-repo project, otherwise repository-qualified.
import assert from 'node:assert/strict';
import { prRefLabel, resolvePrRepo } from '../src/web/pr-ref.js';

const all = ['acme/alpha', 'acme/beta', 'acme/widgets', 'other/widgets'];
// A project with one linked repository shows naked numbers.
assert.equal(prRefLabel('acme/alpha', 12, ['acme/alpha'], all), '#12');
assert.equal(prRefLabel('ACME/Alpha', 12, ['acme/alpha'], all), '#12');
// Even when another owner reuses the repository name, a single-repo project stays naked.
assert.equal(prRefLabel('acme/widgets', 4, ['acme/widgets'], all), '#4');
// A pull request in a repository the single-repo project does not link is qualified.
assert.equal(prRefLabel('acme/beta', 5, ['acme/alpha'], all), 'beta#5');
// Several linked repositories qualify with the repository name.
assert.equal(prRefLabel('acme/alpha', 12, ['acme/alpha', 'acme/beta'], all), 'alpha#12');
// No project: qualified too.
assert.equal(prRefLabel('acme/alpha', 12, [], all), 'alpha#12');
assert.equal(prRefLabel('acme/alpha', 12), 'alpha#12');
// Same repository name under different owners needs the owner.
assert.equal(prRefLabel('acme/widgets', 7, [], all), 'acme/widgets#7');
assert.equal(prRefLabel('other/widgets', 7, ['acme/alpha', 'other/widgets'], all), 'other/widgets#7');
assert.equal(prRefLabel('acme/widgets', 7, ['acme/widgets', 'acme/beta'], all), 'acme/widgets#7');

assert.equal(resolvePrRepo('beta', all), 'acme/beta');
assert.equal(resolvePrRepo('Acme/Widgets', all), 'acme/widgets');
assert.equal(resolvePrRepo('widgets', all), null, 'an ambiguous bare name resolves to nothing');
assert.equal(resolvePrRepo('nothing', all), null);
assert.equal(resolvePrRepo('acme/nothing', all), null);
console.log('PASS pr-ref');
