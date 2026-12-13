// The landing gate discovers root test/*.ts; retain the existing JavaScript suites.
await import(new URL('./chat-ticket-refresh.mjs', import.meta.url).href);
await import(new URL('./chat-ticket-entry.mjs', import.meta.url).href);
