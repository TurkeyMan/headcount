// The landing gate discovers root test/*.ts suites; retain the reviewed .mjs tests.
await import(new URL('./attention.test.mjs', import.meta.url).href);
await import(new URL('./attention-http.mjs', import.meta.url).href);
