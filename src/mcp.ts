// The harness tools as a standalone MCP server over stdio, for runtimes that launch their tool servers as a
// command (Codex), or for a person attaching their own interactive agent to the harness as themselves.
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { now } from './db.ts';
import { companyRootKey } from './company.ts';
import { Harness, HarnessError } from './harness.ts';
import { callToolContent, toolLog, toolsFor } from './tools.ts';
import type { Ctx } from './tools.ts';
import { z } from 'zod';

/**
 * Work out who the caller is. A hosted session presents the id and one-time token the host issued for it;
 * otherwise the server acts as the given human.
 */
export function identify(h: Harness, env: NodeJS.ProcessEnv, fallbackStaffId?: () => number): Ctx {
  if ((env.HARNESS_COMPANY !== undefined && env.HARNESS_COMPANY !== h.context.id)
    || (env.HARNESS_HOME !== undefined && companyRootKey(env.HARNESS_HOME) !== companyRootKey(h.context.home)))
    throw new HarnessError('Company context mismatch.');
  if (env.HARNESS_SESSION) {
    const s = h.session(Number(env.HARNESS_SESSION));
    const token = h.db.get<{ token: string | null }>('SELECT token FROM sessions WHERE id=?', s.id)?.token;
    if (!token || token !== env.HARNESS_TOKEN) throw new HarnessError('Session token rejected.');
    return { h, staffId: s.staff_id, sessionId: s.id, home: s.home_dir ?? undefined };
  }
  if (!fallbackStaffId) throw new HarnessError('No identity for the tool server.');
  return { h, staffId: fallbackStaffId() };
}

export async function serveStdio(ctx: Ctx) {
  const server = new McpServer({ name: 'harness', version: '1.0.0' });
  const record = (line: string) => {
    if (!ctx.sessionId) return;
    mkdirSync(ctx.h.context.logsDir, { recursive: true });
    appendFileSync(join(ctx.h.context.logsDir, `S-${ctx.sessionId}.log`), `[${now()}] ${line}\n`);
  };
  for (const t of toolsFor(ctx.h, ctx.staffId)) {
    server.registerTool(t.name, { description: t.description, inputSchema: t.strict ? z.object(t.shape).strict() : t.shape }, async (args: unknown) => {
      try {
        const content = callToolContent(ctx, t.name, args);   // attachment_view returns an image block (T-22)
        record(toolLog(t.name, args));
        return { content };
      } catch (e) {
        record(toolLog(t.name, args, e));
        return { content: [{ type: 'text' as const, text: (e as Error).message }], isError: true };
      }
    });
  }
  await server.connect(new StdioServerTransport());
}
