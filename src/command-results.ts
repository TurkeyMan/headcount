import { retainVaultBundle } from './vault-bundle.ts';
import { closeSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { DATA_DIR, now } from './db.ts';
import { HarnessError } from './harness.ts';
import type { Harness } from './harness.ts';

export const LOG_CAP = 64 * 1024;
export type CommandResult = {
  id: number; ticket_id: number; item_id: number | null; command: string; cwd: string; exit_code: number;
  started_at: string; ended_at: string; staff_id: number; session_id: number | null; vault_id: number;
  original_bytes: number; retained_bytes: number; screenshot_mime: string | null; note: string; created_at: string;
};
const inside = (root: string, path: string) => { const r = relative(root, path); return !r.startsWith('..') && !isAbsolute(r); };
/** Same pre/post realpath boundary as image uploads; humans use inline text instead of host paths. */
export function commandLogPath(h: Harness, sessionId: number | undefined, home: string | undefined, path: string) {
  if (!sessionId) throw new HarnessError('log_path requires an agent session; send output text instead.');
  const granted = h.writableDirs(sessionId).map(d => resolve(d));
  const dirs = granted.map(d => { try { return realpathSync(d); } catch { return d; } });
  const asked = resolve(home ?? granted[0] ?? '.', path);
  const refuse = () => new HarnessError('Log must be inside your home or a granted work directory.');
  if (![...granted, ...dirs].some(d => inside(d, asked))) throw refuse();
  const file = realpathSync(asked);
  if (!dirs.some(d => inside(d, file))) throw refuse();
  if (!statSync(file).isFile()) throw new HarnessError('Log must be a file.');
  return file;
}
/** Read bounded head/tail even for multi-gigabyte logs. Retained text explicitly marks omitted bytes. */
export function cappedLog(input: { output?: string; file?: string }) {
  const fd = input.file ? openSync(input.file, 'r') : undefined;
  try {
    const source = fd == null ? Buffer.from(input.output ?? '') : undefined;
    const bytes = source?.length ?? statSync(input.file!).size;
    const read = (pos: number, n: number) => {
      if (source) return source.subarray(pos, pos + n).toString('utf8');
      const b = Buffer.alloc(n), got = readSync(fd!, b, 0, n, pos); return b.subarray(0, got).toString('utf8');
    };
    const half = LOG_CAP / 2 - 128;
    const text = bytes <= LOG_CAP ? read(0, bytes) : read(0, half) + `\n[... ${bytes - half * 2} bytes omitted; head and tail retained ...]\n` + read(bytes - half, half);
    return { text, bytes };
  } finally { if (fd != null) closeSync(fd); }
}
export function recordCommand(h: Harness, p: {
  by: number; sessionId?: number; ticket: number; item?: number; command: string; cwd: string; exit_code: number;
  started_at: string; ended_at: string; output?: string; file?: string; note?: string; screenshot?: { name: string; bytes: Buffer };
}) {
  h.ticket(p.ticket); h.staff(p.by);
  if (!p.command.trim() || !p.cwd.trim()) throw new HarnessError('Command and cwd are required.');
  if (!Number.isInteger(p.exit_code)) throw new HarnessError('Exit code must be an integer.');
  if (!Number.isFinite(Date.parse(p.started_at)) || !Number.isFinite(Date.parse(p.ended_at)) || Date.parse(p.ended_at) < Date.parse(p.started_at)) throw new HarnessError('Give valid started_at/ended_at timestamps in order.');
  if (p.sessionId && h.session(p.sessionId).staff_id !== p.by) throw new HarnessError('Session belongs to another staff member.');
  if (p.item && !h.itemsOf('ticket', p.ticket).some(i => i.id === p.item)) throw new HarnessError('Checklist item does not belong to this ticket.');
  const image = p.screenshot ? h.checkImages([p.screenshot])[0] : undefined;
  const log = cappedLog(p);
  // Malformed UTF-8 can expand when decoded; bound the retained UTF-8 bytes as well.
  if (Buffer.byteLength(log.text) > LOG_CAP) {
    const encoded = Buffer.from(log.text), half = LOG_CAP / 2 - 128;
    log.text = encoded.subarray(0, half).toString('utf8') + '\n[... decoded output truncated; head and tail retained ...]\n' + encoded.subarray(-half).toString('utf8');
  }
  const retained = Buffer.byteLength(log.text);
  const files: Record<string, Buffer> = { 'output.txt': Buffer.from(log.text) };
  if (p.screenshot) files.screenshot = p.screenshot.bytes;
  return retainVaultBundle(h, { title: `Command: ${p.command.slice(0, 120)}`, note: p.note, by: p.by, sessionId: p.sessionId, ticket: p.ticket, files }, vid => {
      const id = h.db.insert(`INSERT INTO command_results
        (ticket_id,item_id,command,cwd,exit_code,started_at,ended_at,staff_id,session_id,vault_id,original_bytes,retained_bytes,screenshot_mime,note,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, p.ticket, p.item ?? null, p.command, p.cwd, p.exit_code, new Date(p.started_at).toISOString(), new Date(p.ended_at).toISOString(), p.by, p.sessionId ?? null, vid, log.bytes, retained, image?.mime ?? null, p.note ?? '', now());
      h.addLink(`T-${p.ticket}`, `V-${vid}`, p.by, `Command result R-${id}`);
      return commandResult(h, id);
  });
}
export function commandResult(h: Harness, id: number): CommandResult {
  const row = h.db.get<CommandResult>('SELECT * FROM command_results WHERE id=?', id);
  if (!row) throw new HarnessError(`No such command result: R-${id}`);
  return row;
}
export function commandFile(h: Harness, id: number, screenshot = false) {
  const r = commandResult(h, id), root = join(DATA_DIR, 'vault');
  const dir = h.vaultPath(r.vault_id), expected = join(root, String(r.vault_id), 'command-result');
  if (resolve(dir) !== resolve(expected) || !inside(realpathSync(root), realpathSync(dir))) throw new HarnessError('Invalid command vault path.');
  const file = join(dir, screenshot ? 'screenshot' : 'output.txt');
  if (!inside(realpathSync(dir), realpathSync(file))) throw new HarnessError('Invalid command file path.');
  if (screenshot && !r.screenshot_mime) throw new HarnessError('No screenshot on this command result.');
  return { file, mime: screenshot ? r.screenshot_mime! : 'text/plain; charset=utf-8' };
}
export function commandResults(h: Harness, ticket: number) {
  return h.db.all<CommandResult>('SELECT * FROM command_results WHERE ticket_id=? ORDER BY id DESC', ticket);
}
export function commandOutput(h: Harness, id: number) { return readFileSync(commandFile(h, id).file, 'utf8'); }
