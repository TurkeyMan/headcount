// Run the Windows service provider's host-independent contract tests in the landing suite.
await import(new URL('../tools/forge-service/provider.test.mjs', import.meta.url).href);
