// Root suite entry; the browser driver stays explicitly invoked and nested.
await import(new URL('./panel-resizer.mjs',import.meta.url).href);
