// The harness tools as a standalone MCP server over stdio, for runtimes that launch their tool servers as a
// command (Codex), or for a person attaching their own interactive agent to the harness as themselves.
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { isPeerSend, requestPeerSend } from './peer-chat-requests.ts';
import { now } from './db.ts';
import { companyRootKey } from './company.ts';
import { Harness, HarnessError } from './harness.ts';
import { McpHeadCalls, callToolContentWaiting, toolLog, toolsFor } from './tools.ts';
import type { Ctx } from './tools.ts';
import { z } from 'zod';

export const TOOL_SCHEMA_LOOKUP = 'tool_schema';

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
  const heads = new McpHeadCalls();
  server.server.onclose = () => heads.close();
  const record = (line: string) => {
    if (!ctx.sessionId) return;
    mkdirSync(ctx.h.context.logsDir, { recursive: true });
    appendFileSync(join(ctx.h.context.logsDir, `S-${ctx.sessionId}.log`), `[${now()}] ${line}\n`);
  };
  const tools = new Map(toolsFor(ctx.h, ctx.staffId).map(t => [t.name, {
    description: t.description, inputSchema: t.strict ? z.strictObject(t.shape) : z.object(t.shape),
  }]));
  for (const [name, definition] of tools) {
    server.registerTool(name, definition, async (args: unknown, extra) => {
      try {
        const content = ctx.sessionId && isPeerSend(ctx.h, name, args)
          ? [{ type: 'text' as const, text: await requestPeerSend(ctx.h, ctx.sessionId, process.env.HARNESS_TOKEN!, name, args) }]
          : await callToolContentWaiting({ ...ctx, heads, signal: extra.signal }, name, args);   // attachment_view returns an image block
        record(toolLog(name, args));
        return { content };
      } catch (e) {
        record(toolLog(name, args, e));
        return { content: [{ type: 'text' as const, text: (e as Error).message }], isError: true };
      }
    });
  }
  if (ctx.sessionId && ctx.h.session(ctx.sessionId).runtime === 'gemini') {
    const inputSchema = z.strictObject({ tools: z.array(z.string()).min(1).max(5) });
    const description = 'Get the input schemas and descriptions of up to five Headcount tools by exact name.';
    tools.set(TOOL_SCHEMA_LOOKUP, { description, inputSchema });
    server.registerTool(TOOL_SCHEMA_LOOKUP, { description, inputSchema, annotations: { readOnlyHint: true } }, async args => {
      const schemas = [...new Set(args.tools)].map(name => {
        const tool = tools.get(name);
        if (!tool) return { name, error: 'Tool is not available on this bridge' };
        return { name, description: tool.description, inputSchema: z.toJSONSchema(tool.inputSchema, { target: 'draft-7', io: 'input' }) };
      });
      record(toolLog(TOOL_SCHEMA_LOOKUP, args));
      return { content: [{ type: 'text', text: JSON.stringify(schemas) }] };
    });
  }
  await server.connect(new StdioServerTransport());
}
