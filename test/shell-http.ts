// Actual no-build server seam with throwaway data, no host or provider calls.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = mkdtempSync(join(tmpdir(), 'harness-shell-'));
process.env.HARNESS_HOME = dir;
const { Harness } = await import('../src/harness.ts');
const { startWeb } = await import('./fixtures/web-authenticated.ts');
const h = new Harness();
h.definePosition({ slug:'principal',title:'Principal',can_manage:true });
h.hire({ handle:'fixture-human',kind:'human',position:'principal' });
const port = Number(process.env.HARNESS_SHELL_TEST_PORT ?? 0);
const web = await new Promise<ReturnType<typeof startWeb>>(ready => {
  const app = startWeb(h, { me: 'fixture-human', port, onListening: () => ready(app) });
});
try {
  const page = await fetch(web.url);
  const source = await page.text();
  assert.equal(page.status,200);
  assert.match(source, /<script type="module">/);
  assert.doesNotMatch(source, /\son(?:click|change|input|load)\s*=|javascript:|\beval\(/i);
  for (const name of ['management-application.js','management-recovery.js','role-access.js','projects.js','projects.css','company-binding.js','company-context.js','company-selector.js','company-message-transport.js','shell.js','shell.css','attention.js','attention.css','attention-binding.js','tickets.js','markdown.js','tickets.css','personal-conversations.js','personal-conversations.css','message-state.js','message-renderer.js','message-panes.js','message-workspace.js','message-panes.css']) {
    const mime=name.endsWith('.js')?'text/javascript':'text/css';
    const reply=await fetch(web.url+'/assets/'+name);
    assert.equal(reply.status,200);
    assert.match(reply.headers.get('content-type') || '',new RegExp(mime));
    assert.equal(await reply.text(),readFileSync(new URL('../src/web/'+name,import.meta.url),'utf8'));
  }
  for (const path of ['/assets/unknown.js','/assets/%2e%2e%2fsrc%2fdb.ts','/assets/company-registry.js']) {
    assert.equal((await fetch(web.url+path)).status,404,path);
  }
  console.log('PASS no-build module startup source, exact allowlisted assets/MIME, unknown/traversal rejection, inline-handler/global audit');
} finally {
  web.close(); h.db.raw.close(); rmSync(dir,{recursive:true,force:true});
}
