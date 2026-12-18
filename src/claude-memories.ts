/**
 * Claude Code project memories: `<config dir>/projects/<folder>/memory/*.md`, indexed by `MEMORY.md`.
 * Reads stay inside the account's real `projects` directory. Symlinks, junctions, hard links, oversized files and
 * redirected folders are refused. Nothing here is reachable from agent tools.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import { CTX_KEY_MAX, CTX_MAX, HarnessError, type Account, type Harness, type Staff } from './harness.ts';
import { nativeProfileDir } from './native-session-profile.ts';
import { containsPath } from './worker-workdirs.ts';

export const MEMORY_LIMITS = Object.freeze({ files: 200, fileBytes: 128 * 1024, totalBytes: 4 * 1024 * 1024, folders: 2000 });
const SUMMARY_MAX = 160;
const folderName = /^[A-Za-z0-9-]{1,255}$/;
const fileName = /^[^\\/\x00-\x1f]{1,200}\.md$/i;

export type ClaudeMemory = { file: string; key: string; summary: string; value: string; type: string | null };
export type MemorySkip = { file: string; reason: string };
export type MemoryStatus = 'new' | 'update' | 'same' | 'skip';
export type MemoryPreviewRow = { file: string; key: string | null; summary: string; chars: number; type: string | null;
  status: MemoryStatus; reason?: string };

const fail = (message: string): never => { throw new HarnessError(message); };
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const clip = (s: string, max: number) => s.length > max ? s.slice(0, max - 1).trimEnd() + '…' : s;

/** Claude Code's folder name for a working directory: every character outside [A-Za-z0-9] becomes '-'. */
export const claudeProjectFolder = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, '-');

/** The real `projects` directory of a profile, refusing a redirected one. Undefined when it does not exist. */
export function claudeProjectsRoot(profileDir: string): string | undefined {
  let profile: string;
  try { profile = realpathSync.native(profileDir); } catch { return undefined; }
  const projects = join(profile, 'projects');
  let root: string;
  try { root = realpathSync.native(projects); } catch { return undefined; }
  if (relative(projects, root) || !lstatSync(projects).isDirectory()) fail('The Claude projects directory is redirected outside its profile.');
  return root;
}

/** A project's memory directory, only when neither it nor its folder is a link out of the profile. */
function memoryDir(root: string, folder: string): string | undefined {
  if (!folderName.test(folder)) fail('Choose a Claude project folder from the list.');
  const project = join(root, folder), dir = join(project, 'memory');
  try {
    if (!lstatSync(project).isDirectory() || !lstatSync(dir).isDirectory()) return undefined;
    const actual = realpathSync.native(dir);
    if (relative(dir, actual) || !containsPath(root, actual)) return undefined;
    return dir;
  } catch { return undefined; }
}

function topicFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    // Links are listed so the preview can show them as refused; readInside never follows them.
    .filter(e => (e.isFile() || e.isSymbolicLink()) && fileName.test(e.name) && e.name.toLowerCase() !== 'memory.md')
    .map(e => e.name).sort((a, b) => a.localeCompare(b));
}

/** Read one regular file inside dir with a byte cap. Returns a reason string when the file is refused. */
function readInside(dir: string, name: string, max: number): { text: string; bytes: number } | string {
  const path = join(dir, name);
  let fd: number | undefined;
  try {
    const link = lstatSync(path);
    if (!link.isFile()) return 'not a regular file';
    if (link.size > max) return `larger than ${Math.round(max / 1024)} KiB`;
    const actual = realpathSync.native(path);
    if (relative(path, actual) || !containsPath(dir, actual)) return 'outside the memory folder';
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.ino !== link.ino || stat.dev !== link.dev) return 'changed while reading';
    if (stat.nlink > 1) return 'hard-linked';
    if (stat.size > max) return `larger than ${Math.round(max / 1024)} KiB`;
    const bytes = Buffer.alloc(stat.size);
    const read = stat.size ? readSync(fd, bytes, 0, stat.size, 0) : 0;
    return { text: bytes.toString('utf8', 0, read).replace(/^﻿/, '').replace(/\r\n?/g, '\n'), bytes: read };
  } catch { return 'unreadable'; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** Simple YAML frontmatter: top-level `key: value` lines and one nested level (Claude's `metadata.type`). */
export function parseFrontmatter(text: string): { fields: Record<string, string>; body: string } {
  const fields: Record<string, string> = {};
  if (!text.startsWith('---\n')) return { fields, body: text };
  const end = text.indexOf('\n---', 3);
  if (end < 0 || !/^\n---[ \t]*(?:\n|$)/.test(text.slice(end, end + 8))) return { fields, body: text };
  let parent = '';
  for (const line of text.slice(4, end).split('\n')) {
    const m = /^(\s*)([A-Za-z_][\w-]*):[ \t]*(.*)$/.exec(line);
    if (!m) continue;
    const value = m[3].trim().replace(/^(["'])(.*)\1$/, '$2');
    if (!m[1]) { parent = m[2]; if (value) fields[m[2]] = value; }
    else if (parent && value) fields[`${parent}.${m[2]}`] = value;
  }
  return { fields, body: text.slice(text.indexOf('\n', end + 1) + 1 || text.length) };
}

/** `- [Title](file.md) — hook` lines of MEMORY.md, keyed by lower-case file name. */
export function parseMemoryIndex(text: string): Map<string, string> {
  const hooks = new Map<string, string>();
  for (const line of text.split('\n')) {
    const m = /^\s*[-*+]\s*\[([^\]]*)\]\(<?([^)>]+?)>?\)\s*(?:[—–:-]+\s*(.*))?$/.exec(line);
    if (!m) continue;
    const file = decodeURIComponent(m[2].trim()).replace(/^\.\//, '');
    if (/[\\/]/.test(file)) continue;
    hooks.set(file.toLowerCase(), oneLine(m[3] || m[1]));
  }
  return hooks;
}

/** Parse every topic file of a project's memory folder within the byte limits. */
export function readClaudeMemories(profileDir: string, folder: string): { memories: ClaudeMemory[]; skipped: MemorySkip[] } {
  const root = claudeProjectsRoot(profileDir);
  const dir = root && memoryDir(root, folder);
  if (!dir) return fail('That Claude project folder has no readable memory folder.');
  const index = readInside(dir, 'MEMORY.md', MEMORY_LIMITS.fileBytes);
  const hooks = typeof index === 'string' ? new Map<string, string>() : parseMemoryIndex(index.text);
  let total = typeof index === 'string' ? 0 : index.bytes;
  const memories: ClaudeMemory[] = [], skipped: MemorySkip[] = [], keys = new Set<string>();
  const files = topicFiles(dir);
  for (const [i, file] of files.entries()) {
    if (i >= MEMORY_LIMITS.files) { skipped.push({ file, reason: `over the ${MEMORY_LIMITS.files}-file limit` }); continue; }
    const read = readInside(dir, file, MEMORY_LIMITS.fileBytes);
    if (typeof read === 'string') { skipped.push({ file, reason: read }); continue; }
    if ((total += read.bytes) > MEMORY_LIMITS.totalBytes) { skipped.push({ file, reason: 'over the total size limit' }); continue; }
    const { fields, body } = parseFrontmatter(read.text);
    const value = body.trim();
    const key = oneLine(fields.name || file.replace(/\.md$/i, '')).slice(0, CTX_KEY_MAX).trim();
    if (!value) { skipped.push({ file, reason: 'empty body' }); continue; }
    if (value.length > CTX_MAX) { skipped.push({ file, reason: `body over ${CTX_MAX} characters` }); continue; }
    if (!key) { skipped.push({ file, reason: 'no key' }); continue; }
    if (keys.has(key)) { skipped.push({ file, reason: `duplicate key "${key}"` }); continue; }
    keys.add(key);
    const summary = clip(oneLine(fields.description || hooks.get(file.toLowerCase()) || ''), SUMMARY_MAX);
    const type = oneLine(fields.type || fields['metadata.type'] || '').slice(0, 40) || null;
    memories.push({ file, key, summary, value, type });
  }
  return { memories, skipped };
}

/** Project folders of a profile that hold at least one topic memory. */
export function claudeMemoryFolders(profileDir: string): { folder: string; count: number }[] {
  const root = claudeProjectsRoot(profileDir);
  if (!root) return [];
  const out: { folder: string; count: number }[] = [];
  const entries = readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory() && folderName.test(e.name));
  for (const entry of entries.slice(0, MEMORY_LIMITS.folders)) {
    const dir = memoryDir(root, entry.name);
    if (!dir) continue;
    try {
      const count = topicFiles(dir).length;
      if (count) out.push({ folder: entry.name, count });
    } catch { /* a folder may disappear while listing */ }
  }
  return out;
}

/** Find the memory folder Claude Code uses for a working directory. Long names are truncated and suffixed by Claude Code. */
export function claudeFolderFor(profileDir: string, cwd: string): string | undefined {
  const name = claudeProjectFolder(cwd);
  const root = claudeProjectsRoot(profileDir);
  if (!root) return undefined;
  if (name.length <= 200) return memoryDir(root, name) ? name : undefined;
  const prefix = name.slice(0, 200).toLowerCase() + '-';
  const match = readdirSync(root).filter(f => f.toLowerCase().startsWith(prefix) && folderName.test(f));
  return match.length === 1 && memoryDir(root, match[0]) ? match[0] : undefined;
}

/** Compare parsed memories with a scope's stored ones: new keys, changed bodies or summaries, and identical ones. */
export function previewRows(h: Harness, scope: { type: 'staff' | 'position' | 'project'; id: number } | null,
  read: { memories: ClaudeMemory[]; skipped: MemorySkip[] }): MemoryPreviewRow[] {
  const stored = new Map((scope ? h.ctxList(scope.type, scope.id) : []).map(r => [r.key, r]));
  return [
    ...read.memories.map(m => {
      const existing = stored.get(m.key);
      const status: MemoryStatus = !existing ? 'new' : existing.value === m.value && existing.summary === m.summary ? 'same' : 'update';
      return { file: m.file, key: m.key, summary: m.summary, chars: m.value.length, type: m.type, status };
    }),
    ...read.skipped.map(s => ({ file: s.file, key: null, summary: '', chars: 0, type: null, status: 'skip' as const, reason: s.reason })),
  ];
}

/** Write the chosen new or changed memories into one scope in a single transaction. Identical ones are left alone. */
export function applyMemories(h: Harness, by: Staff, scope: string, read: { memories: ClaudeMemory[] }, keys?: readonly string[]) {
  const target = h.ctxScope(by, scope, true);
  const wanted = keys ? new Set(keys) : undefined;
  const result = { scope: target.scope, added: [] as string[], updated: [] as string[], unchanged: [] as string[] };
  h.db.tx(() => {
    const stored = new Map(h.ctxList(target.type, target.id).map(r => [r.key, r]));
    for (const m of read.memories) {
      if (wanted && !wanted.has(m.key)) continue;
      const existing = stored.get(m.key);
      if (existing && existing.value === m.value && existing.summary === m.summary) { result.unchanged.push(m.key); continue; }
      h.ctxSet(by, target.scope === 'me' ? '@' + by.handle : target.scope, m.key, m.value, m.summary);
      (existing ? result.updated : result.added).push(m.key);
    }
  });
  return result;
}

/** Paths a project is likely to have been worked from: its folders, its roles' folders and imported workers' launch folders. */
export function projectCandidatePaths(h: Harness, slug: string): { path: string; why: string }[] {
  const project = h.project(slug), out: { path: string; why: string }[] = [];
  const add = (path: unknown, why: string) => { if (typeof path === 'string' && path) out.push({ path, why }); };
  for (const path of JSON.parse(h.db.get<{ w: string }>('SELECT additional_workdirs w FROM projects WHERE id=?', project.id)?.w ?? '[]'))
    add(path, 'project folder');
  for (const p of h.positions().filter(p => p.project_id === project.id))
    for (const grant of h.positionWorkdirs(p.id)) add(grant.path, `${p.slug} folder`);
  for (const t of h.db.all<{ id: number; workdirs: string }>(
    `SELECT id, workdirs FROM tickets WHERE project_id=? AND workdirs IS NOT NULL ORDER BY id DESC LIMIT 200`, project.id)) {
    try { for (const path of JSON.parse(t.workdirs) as unknown[]) add(path, 'ticket folder'); } catch { /* legacy text */ }
  }
  // Only imported sessions that belong to this project, through their role or their ticket.
  for (const s of h.db.all<{ launch_cwd: string; handle: string }>(
    `SELECT DISTINCT s.launch_cwd, st.handle FROM sessions s JOIN staff st ON st.id=s.staff_id
       LEFT JOIN positions p ON p.id=s.position_id LEFT JOIN tickets t ON t.id=s.ticket_id
     WHERE s.import_provider='claude' AND s.launch_cwd IS NOT NULL AND (p.project_id=? OR t.project_id=?)
     ORDER BY s.id DESC LIMIT 200`, project.id, project.id))
    add(s.launch_cwd, `imported @${s.handle}`);
  return out;
}

/** Memory folders of an account's profile, with folders matching the project's paths first. */
export function suggestedFolders(h: Harness, account: Account, slug: string) {
  const candidates = projectCandidatePaths(h, slug);
  const folders = claudeMemoryFolders(nativeProfileDir(account)).map(f => {
    const match = candidates.find(c => claudeProjectFolder(c.path).toLowerCase() === f.folder.toLowerCase());
    return { ...f, path: match?.path ?? null, why: match?.why ?? null };
  });
  return folders.sort((a, b) => Number(!!b.path) - Number(!!a.path) || a.folder.localeCompare(b.folder));
}
