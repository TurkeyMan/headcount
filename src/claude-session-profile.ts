/** Isolate the Agent SDK's environment-dependent filesystem APIs from the Serve process. */
import { archiveSession, forkSession, getSessionInfo, listSessions, unarchiveSession } from '@anthropic-ai/claude-agent-sdk';
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { homedir } from 'node:os';
import { containsPath } from './worker-workdirs.ts';

const transcriptName = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.jsonl$/i;

function transcripts(root: string) {
  const files = new Map<string, string | null>();
  for (const project of readdirSync(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const dir = join(root, project.name);
    try {
      if (relative(dir, realpathSync.native(dir))) continue;
      for (const file of readdirSync(dir, { withFileTypes: true })) {
        if (!file.isFile() || !transcriptName.test(file.name)) continue;
        files.set(file.name, files.has(file.name) ? null : join(dir, file.name));
      }
    } catch { /* a project may disappear while the profile is listed */ }
  }
  return files;
}

function settings(root: string, file: string): { cwd?: string; model?: string; effort?: string } | undefined {
  let fd: number | undefined;
  try {
    const actual = realpathSync.native(file);
    if (!containsPath(root, actual) || relative(file, actual) || !lstatSync(actual).isFile()) return;
    fd = openSync(actual, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || relative(actual, realpathSync.native(file))) return;
    const size = Math.min(stat.size, 256 * 1024);
    const bytes = Buffer.alloc(size);
    const read = readSync(fd, bytes, 0, size, stat.size - size);
    const lines = bytes.toString('utf8', 0, read).split('\n');
    if (stat.size > size) lines.shift();
    let cwd: string | undefined, model: string | undefined, effort: string | undefined;
    for (const line of lines.reverse()) {
      try {
        const entry = JSON.parse(line);
        if ((entry.type === 'user' || entry.type === 'assistant') && entry.isSidechain !== true &&
            typeof entry.cwd === 'string' && entry.cwd.length <= 1024 && isAbsolute(entry.cwd))
          cwd ??= entry.cwd;
        if (entry.type === 'assistant' && typeof entry.message?.model === 'string' && !entry.message.model.startsWith('<'))
          model ??= entry.message.model.slice(0, 160);
        if (typeof entry.effort === 'string' && /^(low|medium|high|xhigh|max)$/.test(entry.effort))
          effort ??= entry.effort;
      } catch { /* a partial or older row may omit metadata */ }
      if (cwd && model && effort) break;
    }
    return { cwd, model, effort };
  } catch { return; }
  finally { if (fd !== undefined) closeSync(fd); }
}

const [action, source, cwd] = process.argv.slice(2);
try {
  if (action === 'list') {
    const projects = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
    if (!existsSync(projects)) console.log('[]');
    else {
      const profile = realpathSync.native(join(projects, '..'));
      const root = realpathSync.native(join(profile, 'projects'));
      if (relative(join(profile, 'projects'), root)) throw new Error('Claude projects directory is redirected');
      const files = transcripts(root);
      const rows = await listSessions();
      console.log(JSON.stringify(rows.flatMap(s => {
        const name = s.sessionId + '.jsonl';
        if (!transcriptName.test(name)) return [];
        const preferred = s.cwd && settings(root, join(root, s.cwd.replace(/[^a-zA-Z0-9]/g, '-'), name));
        const file = files.get(name);
        const metadata = preferred || (file && settings(root, file));
        if (!metadata) return [];
        const title = s.customTitle || (s.summary === s.firstPrompt ? undefined : s.summary);
        return [{ id: s.sessionId, title: title?.slice(0, 180), updated: s.lastModified,
          ...metadata, cwd: s.cwd || metadata.cwd }];
      })));
    }
  } else if (action === 'fork' && source && cwd) {
    const result = await forkSession(source, { dir: cwd, title: 'Headcount worker session' });
    console.log(JSON.stringify({ id: result.sessionId }));
  } else if ((action === 'archive' || action === 'unarchive') && source && transcriptName.test(source + '.jsonl')) {
    // The mark lives beside the local transcript in this profile; the transcript itself is left as it is.
    const want = action === 'archive';
    let state: string;
    try {
      await (want ? archiveSession : unarchiveSession)(source);
      const info = await getSessionInfo(source);
      state = info && (info.archived === true) === want ? `${action}d` : 'unconfirmed';
    } catch (error) {
      if (!/not found in any project directory/i.test((error as Error).message)) throw error;
      state = 'missing';
    }
    console.log(JSON.stringify({ state }));
  } else process.exitCode = 1;
} catch { process.exitCode = 1; }
