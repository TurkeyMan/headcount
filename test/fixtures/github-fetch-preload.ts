import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';

// Test-process preload. Only GitHub HTTPS traffic is relayed to the loopback fixture.
const mock = new URL(process.env.HARNESS_FIXTURE_GITHUB_URL!);
assert.equal(mock.protocol, 'http:');
assert.equal(mock.hostname, '127.0.0.1');
const nativeFetch = globalThis.fetch;
globalThis.fetch = (input, options) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin !== 'https://api.github.com' && url.origin !== 'https://github.com') return nativeFetch(input, options);
  return nativeFetch(mock, {
    method: 'POST', redirect: 'error', signal: options?.signal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: url.href, method: options?.method, headers: [...new Headers(options?.headers)],
      body: options?.body == null ? undefined : String(options.body), redirect: options?.redirect }),
  });
};

// Pause inside the write so the fixture parent can kill Serve without unwinding the request.
const exitOn = process.env.HARNESS_FIXTURE_GITHUB_EXIT;
if (exitOn) {
  const { GithubTokenStore } = await import('../../src/github-token-store.ts');
  const pause = () => {
    writeFileSync(process.env.HARNESS_FIXTURE_GITHUB_EXIT_MARKER!, exitOn);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
    throw new Error('Fixture did not terminate Serve at the credential write');
  };
  if (exitOn === 'publish') {
    const write = GithubTokenStore.prototype.write;
    GithubTokenStore.prototype.write = function (...args) {
      write.apply(this, args);
      pause();
    };
  } else {
    assert.equal(exitOn, 'retire');
    GithubTokenStore.prototype.remove = pause;
  }
}

// Managed mirrors fetch from and push to a local remote instead of github.com. Each credential Serve issues for Git or a
// GitHub write is logged with the forge that issued it, the company it was for, whether it was for a write and a hash of
// the token, never the token itself.
const gitRemote = process.env.HARNESS_FIXTURE_GIT_REMOTE;
if (gitRemote) {
  const [{ ManagedWorktrees }, { GithubForge }, { createHash }, { appendFileSync }] = await Promise.all([
    import('../../src/managed-worktrees.ts'), import('../../src/github-forge.ts'), import('node:crypto'), import('node:fs'),
  ]);
  const log = process.env.HARNESS_FIXTURE_GIT_LOG!;
  const tick = ManagedWorktrees.prototype.tick;
  ManagedWorktrees.prototype.tick = function (this: any) {
    Object.assign(this.opts, { remoteUrl: () => gitRemote, protocols: ['file'] });
    return tick.call(this);
  };
  const gitToken = GithubForge.prototype.gitToken;
  GithubForge.prototype.gitToken = async function (this: any, h, account, repo, write = false) {
    const token = await gitToken.call(this, h, account, repo, write);
    appendFileSync(log, JSON.stringify({ forge: this.h.context.id, company: h.context.id, account, repo, write,
      token: createHash('sha256').update(token).digest('hex') }) + '\n');
    return token;
  };
}
