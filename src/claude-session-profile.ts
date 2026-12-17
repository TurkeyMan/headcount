/** Isolate the Agent SDK's environment-dependent filesystem APIs from the Serve process. */
import { forkSession, listSessions } from '@anthropic-ai/claude-agent-sdk';
import { closeSync, openSync, fstatSync, readSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { containsPath } from './worker-workdirs.ts';

function settings(id: string, cwd?: string): { model?: string; effort?: string } {
  if (!cwd || !/^[0-9a-f-]{36}$/i.test(id)) return {};
  let fd: number | undefined;
  try {
    const root = realpathSync.native(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects'));
    const file = realpathSync.native(join(root, cwd.replace(/[^a-zA-Z0-9]/g, '-'), id + '.jsonl'));
    if (!containsPath(root, file)) return {};
    fd = openSync(file, 'r');
    const stat = fstatSync(fd);
    if (!stat.isFile()) return {};
    const size = Math.min(stat.size, 256 * 1024);
    const bytes = Buffer.alloc(size);
    const read = readSync(fd, bytes, 0, size, stat.size - size);
    const lines = bytes.toString('utf8', 0, read).split('\n').reverse();
    let model: string | undefined, effort: string | undefined;
    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        if (entry.type === 'assistant' && typeof entry.message?.model === 'string' && !entry.message.model.startsWith('<'))
          model ??= entry.message.model;
        if (typeof entry.effort === 'string' && /^(low|medium|high|xhigh|max)$/.test(entry.effort))
          effort ??= entry.effort;
      } catch { /* a partial or older row may omit metadata */ }
      if (model && effort) break;
    }
    return { model, effort };
  } catch { return {}; }
  finally { if (fd !== undefined) closeSync(fd); }
}

const [action, source, cwd] = process.argv.slice(2);
try {
  if (action === 'list') {
    const rows = await listSessions({ limit: 160 });
    console.log(JSON.stringify(rows.map(s => ({ id: s.sessionId, title: s.customTitle || s.summary, cwd: s.cwd, updated: s.lastModified,
      ...settings(s.sessionId, s.cwd) }))));
  } else if (action === 'fork' && source && cwd) {
    const result = await forkSession(source, { dir: cwd, title: 'Headcount worker session' });
    console.log(JSON.stringify({ id: result.sessionId }));
  } else process.exitCode = 1;
} catch { process.exitCode = 1; }
