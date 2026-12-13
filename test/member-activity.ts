// Normal root-suite discovery includes both real HTTP and renderer lifetime checks.
await import(new URL('./member-activity/api.ts',import.meta.url).href);
await import(new URL('./member-activity-lifecycle.mjs',import.meta.url).href);
