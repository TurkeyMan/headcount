import assert from 'node:assert/strict';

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
