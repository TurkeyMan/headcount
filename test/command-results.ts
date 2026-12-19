// Isolated command evidence checks; --serve leaves the same populated fixture for a browser helper.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
const dir = mkdtempSync(join(tmpdir(), 'command-evidence-'));
process.env.HARNESS_HOME = dir;
const { Harness } = await import('../src/harness.ts');
const { callTool, callToolContent } = await import('../src/tools.ts');
const { commandFile, commandOutput, LOG_CAP, commandLogPath } = await import('../src/command-results.ts');
const { startWeb } = await import('./fixtures/web-authenticated.ts');
const h = new Harness();
h.definePosition({ slug: 'principal', title: 'Principal', can_manage: true });
h.hire({ handle: 'manu', kind: 'human', position: 'principal' });
h.hire({ handle: 'helper', kind: 'agent' });
const human = h.staff('manu').id, helper = h.staff('helper').id;
const ticket = h.createTicket({ by: human, title: 'Command evidence demo', assignee: 'helper' });
const item = h.addItem({ on: `T-${ticket}`, kind: 'check', text: 'Verify build output', by: helper });
const session = h.db.insert("INSERT INTO sessions (staff_id,status,home_dir,ticket_id,created_at,updated_at) VALUES (?,'idle',?,?,?,?)", helper, dir, ticket, new Date().toISOString(), new Date().toISOString());
const ctx = { h, staffId: helper, sessionId: session, home: dir };
const invoke = (name: string, args: any) => callTool(ctx, name, args);
const common = { ticket, item, command: 'npm run build <script>alert(1)</script> --output=' + 'build-output'.repeat(30), cwd: join(dir, 'long-working-directory'.repeat(15)), exit_code: 1, started_at: '2026-12-12T00:00:00Z', ended_at: '2026-12-12T00:00:01Z' };
// A wide valid PNG catches screenshot overflow that a 1x1 image cannot expose.
const pngChunk = (type: string, bytes: Buffer) => {
  const body = Buffer.concat([Buffer.from(type), bytes]), size = Buffer.alloc(4), crc = Buffer.alloc(4);
  size.writeUInt32BE(bytes.length); let sum = 0xffffffff;
  for (const byte of body) { sum ^= byte; for (let bit = 0; bit < 8; bit++) sum = (sum >>> 1) ^ ((sum & 1) ? 0xedb88320 : 0); }
  crc.writeUInt32BE((sum ^ 0xffffffff) >>> 0); return Buffer.concat([size, body, crc]);
};
const header = Buffer.alloc(13); header.writeUInt32BE(1200); header.writeUInt32BE(200, 4); header[8] = 8; header[9] = 2;
const pixels = Buffer.alloc((1200 * 3 + 1) * 200, 160);
for (let y = 0; y < 200; y++) pixels[y * (1200 * 3 + 1)] = 0;
const png = Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(pixels)), pngChunk('IEND', Buffer.alloc(0))]);
const file = join(dir, 'build.log'); writeFileSync(file, 'HEAD build started\n' + 'x'.repeat(200000) + '\nTAIL build failed');
const row = JSON.parse(invoke('record_command', { ...common, log_path: file, screenshot: [{ name: 'demo.png', data: png.toString('base64') }], note: 'Failure output retained for diagnosis.' }));
assert.equal(row.item_id, item); assert.equal(row.staff_id, helper); assert.equal(row.session_id, session);
const output = commandOutput(h, row.id);
assert.match(output, /^HEAD/); assert.match(output, /bytes omitted/); assert.match(output, /TAIL build failed$/);
assert.ok(Buffer.byteLength(output) <= LOG_CAP); assert.ok(row.original_bytes > row.retained_bytes);
assert.match(invoke('ticket_get', { ticket }), /R-1:.*proves #1/);
assert.match(invoke('command_result_view', { result: 'R-1' }), /TAIL build failed/);
const content = callToolContent(ctx, 'command_result_view', { result: 'R-1', screenshot: true });
assert.equal(content[1].type, 'image');
assert.equal(readFileSync(commandFile(h, row.id, true).file).toString('base64'), png.toString('base64'));
const count = () => h.db.get<{ n: number }>('SELECT COUNT(*) n FROM command_results')!.n;
for (const overrides of [{ item: 999 }, { started_at: 'invalid' }, { ended_at: '2020-01-01' }, { output: 'both' }, { screenshot: [{ data: 'YWJj' }] }]) {
  assert.throws(() => invoke('record_command', { ...common, log_path: file, ...overrides })); assert.equal(count(), 1);
}
assert.throws(() => invoke('record_command', { ...common, log_path: join(dir, '..', 'elsewhere.log') }), /granted work/);
assert.throws(() => callTool({ h, staffId: human }, 'record_command', { ...common, log_path: file }), /agent session/);
const empty = JSON.parse(invoke('record_command', { ...common, exit_code: 0, output: '' }));
assert.equal(commandOutput(h, empty.id), '');
const binary = join(dir, 'binary.log'); writeFileSync(binary, Buffer.alloc(65536, 255));
const malformed = JSON.parse(invoke('record_command', { ...common, log_path: binary }));
assert.ok(malformed.retained_bytes <= LOG_CAP);
// Filesystem failure must roll back the command row and vault row.
const beforeVault = h.db.get<{ n: number }>('SELECT COUNT(*) n FROM vault')!.n;
const nextVault = h.db.get<{ n: number }>('SELECT MAX(id)+1 n FROM vault')!.n;
const badDir = join(dir, 'vault', String(nextVault), 'command-result'); mkdirSync(badDir, { recursive: true }); mkdirSync(join(badDir, 'output.txt'));
assert.throws(() => invoke('record_command', { ...common, output: 'fail write' }));
assert.equal(h.db.get<{ n: number }>('SELECT COUNT(*) n FROM vault')!.n, beforeVault); assert.equal(count(), 3);
// Deny symlink escapes if the OS allows creating links.
const { symlinkSync } = await import('node:fs');
const outside = mkdtempSync(join(tmpdir(), 'outside-log-'));
writeFileSync(join(outside, 'secret.txt'), 'secret');
try {
  const link = join(dir, 'escape');
  symlinkSync(outside, link, 'junction');
  assert.throws(() => commandLogPath(h, session, dir, join(link, 'secret.txt')), /granted work/);
} finally { rmSync(outside, { recursive: true, force: true }); }
const { DB } = await import('../src/db.ts');
const legacyPath = join(dir, 'legacy.db'), legacy = new DB(legacyPath);
legacy.raw.exec('DROP TABLE command_results'); legacy.raw.close();
const upgraded = new DB(legacyPath);
assert.ok(upgraded.get("SELECT name FROM sqlite_master WHERE name='command_results'")); upgraded.raw.close();
const web = await new Promise<ReturnType<typeof startWeb>>(ready => {
  const app = startWeb(h, { me: 'manu', port: Number(process.env.HARNESS_COMMAND_TEST_PORT ?? (process.argv.includes('--serve') ? 18662 : 0)), onListening: () => ready(app) });
});
const detail = await (await fetch(web.url + `/api/ticket/${ticket}`)).json() as any;
assert.equal(detail.command_results.length, 3); assert.equal(detail.command_results[2].item_id, item);
assert.match(detail.command_results[2].tail, /TAIL build failed/);
const downloaded = await fetch(web.url + '/api/command-result/1/log'); assert.equal(await downloaded.text(), output);
assert.equal(downloaded.headers.get('x-content-type-options'), 'nosniff');
assert.equal((await fetch(web.url + '/api/command-result/1/screenshot')).headers.get('content-type'), 'image/png');
assert.equal((await fetch(web.url + '/api/command-result/999/log')).status, 400);
console.log('Command result tests passed: tools, metadata, cap/head/tail, image, validation, sandbox, rollback, API.');
if (process.argv.includes('--serve')) console.log(`Browser fixture: ${web.url}/#/tickets/T-${ticket} / HARNESS_HOME=${dir}`);
else { web.close(); h.db.raw.close(); rmSync(dir, { recursive: true, force: true }); }
