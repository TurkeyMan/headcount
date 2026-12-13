// Static fixture only: no Harness, DB, host, auth or production routing.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
const files = new Map([
  ['/', ['test/fixtures/company-selector.html', 'text/html']],
  ['/src/web/company-context.js', ['src/web/company-context.js', 'text/javascript']],
  ['/src/web/company-selector.js', ['src/web/company-selector.js', 'text/javascript']],
]);
const server = createServer(async (request, response) => {
  const file = files.get(request.url);
  if (!file) { response.writeHead(404).end(); return; }
  try { response.writeHead(200, { 'content-type': file[1] }).end(await readFile(new URL('../' + file[0], import.meta.url))); }
  catch { response.writeHead(500).end(); }
});
server.listen(18688, '127.0.0.1', () => console.log('Fixture http://127.0.0.1:18688'));
