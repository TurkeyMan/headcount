// Standalone renderer fixture. Synthetic data/tools only; no production HARNESS_HOME.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const root = new URL('../', import.meta.url);
const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>T-103 isolated ticket regression fixture</title><link rel="stylesheet" href="/tickets.css">
<style>body{margin:0;background:#171d28;color:#dbe1ec;font:13px system-ui}#controls{padding:8px;border-bottom:1px solid #465166;display:flex;gap:5px;flex-wrap:wrap}#layout{display:grid;grid-template-columns:280px minmax(0,1fr);height:calc(100vh - 65px)}#sidebar,#detail{overflow:auto;min-width:0}#sidebar{border-right:1px solid #465166}button{cursor:pointer}#report{white-space:pre-wrap;overflow-wrap:anywhere}a{color:#83baff}@media(max-width:759px){#layout{display:block;height:auto}#sidebar{max-height:240px;border-bottom:1px solid #465166}#detail{min-height:70vh}}</style>
<div id="controls"><button id="run">Run assertions</button><button data-ticket="T-1">Epic</button><button data-ticket="T-2">Task</button><button data-ticket="T-3">Blocked</button><button data-ticket="T-4">Completed</button><button id="denied">Toggle denied</button><span id="status">Ready · synthetic fixture only</span></div>
<div id="layout"><aside id="sidebar"></aside><main id="detail"></main></div><pre id="report"></pre><script type="module" src="/tickets-browser.js"></script>`;
const files: Record<string, [string, string]> = {
  '/tickets.js': ['src/web/tickets.js', 'text/javascript'],
  '/markdown.js': ['src/web/markdown.js', 'text/javascript'],
  '/tickets.css': ['src/web/tickets.css', 'text/css'],
  '/tickets-browser.js': ['test/tickets-browser.js', 'text/javascript'],
};
const server = createServer((req,res) => {
  const pathname = new URL(req.url!, 'http://localhost').pathname;
  res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');
  if(pathname === '/') {res.setHeader('Content-Type','text/html; charset=utf-8');return res.end(html);}
  if(pathname === '/api/command-result/1/log') {res.setHeader('Content-Type','text/plain');return res.end('HEAD\n[100000 bytes omitted]\nTAIL <script>literal</script>');}
  if(pathname === '/api/command-result/1/screenshot') {res.setHeader('Content-Type','image/svg+xml');return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="200"><rect width="1200" height="200" fill="#6688aa"/><text x="20" y="80">1200px evidence fixture</text></svg>');}
  const file = files[pathname];if(!file){res.statusCode=404;return res.end('Not found');}
  res.setHeader('Content-Type',file[1]+'; charset=utf-8');res.end(readFileSync(new URL(file[0], root)));
});
const port = Number(process.env.HARNESS_TICKETS_TEST_PORT || (process.argv.includes('--serve') ? 19703 : 0));
await new Promise<void>((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));
const address = server.address();
assert.ok(address && typeof address !== 'string');
const url = `http://127.0.0.1:${address.port}`;
for(const path of ['/',...Object.keys(files)]) assert.equal((await fetch(url+path)).status,200);
console.log('Ticket standalone fixture asset checks PASS. Browser assertions required: '+url);
if(!process.argv.includes('--serve'))server.close();
