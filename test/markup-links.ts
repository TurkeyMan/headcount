// Text markup links without a browser: which strings count as filesystem paths, and which pull request mentions resolve.
import assert from 'node:assert/strict';

const { createRefLabels, isCodePath, pathSpans } = await import(new URL('../src/web/markdown.js', import.meta.url).href);
const { linkPrRefs, setKnownPrRepos, withPrContext } = await import(new URL('../src/web/pr-ref.js', import.meta.url).href);

const found = (text: string): string[] => pathSpans(text).map(([a, b]: number[]) => text.slice(a, b));

// Paths in prose: a drive path, a POSIX path of two or more segments, a relative path ending in a file name.
assert.deepEqual(found('run D:\\Code\\harness now'), ['D:\\Code\\harness']);
assert.deepEqual(found('the log is at C:/Users/me/x.log.'), ['C:/Users/me/x.log'], 'a closing full stop is not part of the path');
assert.deepEqual(found('(see tools/forge-service/install.ps1)'), ['tools/forge-service/install.ps1']);
assert.deepEqual(found('edit src/web.ts:123 and .github/workflows/web-boot.yml, then /tmp/out/a.txt'),
  ['src/web.ts:123', '.github/workflows/web-boot.yml', '/tmp/out/a.txt']);
assert.deepEqual(found('in ~/work/repo and ../up/one.md'), ['~/work/repo', '../up/one.md']);
const nested = 'D:\\harness-wt\\T-336-service-riley\\tools\\forge-service\\install.ps1';
assert.deepEqual(found(`cd ${nested}`), [nested], 'a ticket id inside a path stays inside the path');
// A qualified pull request on a dotted repository name is a pull request, not a file.
assert.deepEqual(found('see acme/widget.js#127 and src/widget.js, then acme/widget.js #5'), ['src/widget.js', 'acme/widget.js']);
assert.deepEqual(found('acme/widget.js#127'), []);
// Things that only look a little like paths stay text.
for (const text of ['and/or', 'w/o the fix', '3/4 done', '10/12/2026', 'v1.2/3', 'see index.html', 'https://example.com/a/b.html', 'file:///C:/x/y.txt',
  'owner/repo', 'a.b/c.d', 'T-12/T-13', '#/tickets/T-12', 'ratio 1:2/3', 'id:1/2'])
  assert.deepEqual(found(text), [], text);

// A code span that is only a path: the looser forms count too.
for (const ok of ['D:\\Code\\harness', 'D:\\Program Files\\x\\y.exe', 'tools/forge-service/install.ps1', 'src/web.ts:12:3', './run', '../a/b', '/etc/hosts',
  '~/x', 'tools/forge-service/', 'a/b/c'])
  assert.ok(isCodePath(ok), ok);
for (const no of ['', 'foo', 'T-12', '@bea', 'a b/c', 'owner/repo', 'text/plain', 'https://x.test/a/b', 'npm run test', 'a/b c.txt', 'acme/widget.js#127'])
  assert.ok(!isCodePath(no), no);

// Pull request mentions, with a fake document: only the link targets and text matter.
const doc = {
  createDocumentFragment: () => ({ parts: [] as any[], append(...xs: any[]) { this.parts.push(...xs); } }),
  createElement: () => ({ href: '', target: '', rel: '', textContent: '' }),
};
const links = (text: string, repos?: string[]) =>
  linkPrRefs(text, doc, repos).parts.filter((p: any) => typeof p !== 'string').map((p: any) => [p.textContent, p.href, p.rel]);
const one = ['acme/alpha'], two = ['acme/alpha', 'acme/beta'];
setKnownPrRepos(one);
assert.deepEqual(links('PR #127 is up', one), [['PR #127', 'https://github.com/acme/alpha/pull/127', 'noopener noreferrer']]);
assert.deepEqual(links('see pull request #8, and PRs #9', one).map((l: any) => l[0]), ['pull request #8', 'PRs #9']);
assert.deepEqual(links('a bare #127 stays text outside a ticket', one), [], 'naked numbers need a ticket context');
assert.deepEqual(links('PR #127', two), [], 'with two repositories a bare PR number is ambiguous');
assert.deepEqual(links('PR #127', []), []);
assert.deepEqual(links('alpha#5 and acme/alpha#6', two).map((l: any) => [l[0], l[1]]),
  [['alpha#5', 'https://github.com/acme/alpha/pull/5'], ['alpha#6', 'https://github.com/acme/alpha/pull/6']]);
// A ticket's own project settles it even when several repositories exist; item numbers are not pull requests unless named as one.
withPrContext({ pr_repo: 'acme/beta', items: [{ id: 4 }] }, () => {
  assert.deepEqual(links('PR #127', two).map((l: any) => l[1]), ['https://github.com/acme/beta/pull/127']);
  assert.deepEqual(links('PR #4', two).map((l: any) => l[1]), ['https://github.com/acme/beta/pull/4'], 'PR #4 names a pull request');
  assert.deepEqual(links('item #4', two), [], 'item #4 names a ticket item');
});
// Labels for refs the page was not given: one batched read, links filled in when it lands, absent refs asked once.
const asked: string[][] = [], updated: string[] = [];
const labels = createRefLabels(async (refs: string[]) => { asked.push(refs); return { 'T-1': { short: 'one', title: 'First' }, '@bea': { kind: 'agent', session: 'S-2' } }; });
assert.equal(labels.get('T-1'), undefined, 'unknown until read');
const anchor = {};
labels.track('T-1', anchor, (n: object, l: any) => { assert.equal(n, anchor); updated.push(l.short); });
labels.track('T-9', {}, () => assert.fail('an absent ref is never filled in'));
labels.get('@bea'); labels.get('T-1');
await new Promise(r => setTimeout(r, 20));
assert.deepEqual(asked, [['T-1', 'T-9', '@bea']], 'one batched read, each ref once');
assert.deepEqual(updated, ['one']);
assert.deepEqual(labels.get('T-1'), { short: 'one', title: 'First' });
assert.equal(labels.get('T-9'), null, 'a ref the server does not know is null, not asked again');
assert.deepEqual((labels.get('@bea') as any).session, 'S-2');
await new Promise(r => setTimeout(r, 20));
assert.equal(asked.length, 1);
console.log('PASS markup-links');
