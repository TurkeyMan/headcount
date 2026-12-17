import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { win32 } from 'node:path';
import { z } from 'zod';
import { ForgeTransportError } from './forge-host.ts';
import type { ForgeService } from './forge-service.ts';

const maxReplyBytes = 256 * 1024;
const timeout = 12_000;
const repoId = z.string().regex(/^[1-9]\d{0,18}$/);
const positive = z.number().int().positive();
const bounded = z.string().min(1).max(256);
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const httpStatus = z.number().int().min(100).max(599);
const retryTime = z.number().finite().optional();
const response = z.discriminatedUnion('ok', [
  z.object({ version: z.literal(1), id: z.uuid(), ok: z.literal(true), result: z.unknown().refine(result => result !== undefined) }),
  z.object({ version: z.literal(1), id: z.uuid(), ok: z.literal(false),
    error: z.object({ code: bounded, status: httpStatus.optional(), retryAt: retryTime }) }),
]);
const started = z.object({ attempt: bounded, url: z.string().max(4096) });
const status = z.union([
  z.object({ state: z.enum(['pending', 'denied', 'expired']) }),
  z.object({ state: z.literal('verified'), installationId: repoId, ownerId: repoId, installationRef: bounded }),
]);
const inventory = z.array(z.object({ id: repoId, name: bounded, base: bounded })).max(500);
const pull = z.object({
  status: httpStatus, etag: z.string().max(1024).optional(), retryAt: retryTime,
  body: z.object({
    number: positive.optional(), merged: z.boolean().optional(), merged_at: bounded.optional(),
    merge_commit_sha: sha.optional(), head: z.object({ sha }).optional(),
    base: z.object({ ref: bounded.optional(), repo: z.object({ id: positive.optional() }).optional() }).optional(),
  }).optional(),
});
const checks = z.object({
  testedSha: sha, base: bounded,
  checks: z.array(z.object({
    name: bounded, publisher: bounded, attempt: positive, state: z.enum(['queued', 'running', 'success', 'failure', 'other']),
    url: z.string().max(2048),
  })).max(2000),
}).nullish();

function unavailable() {
  return new Error('The Windows forge service is unavailable.');
}

/** The installed helper verifies the named-pipe server PID against SCM before sending the request. */
export function createWindowsForgeClient(executable: string, {
  prefixArgs = [], timeoutMs = timeout,
}: { prefixArgs?: readonly string[]; timeoutMs?: number } = {}): ForgeService {
  function call<T>(method: keyof ForgeService, params: object, schema: z.ZodType<T>): Promise<T> {
    const id = randomUUID();
    return new Promise((done, reject) => {
      const helper = execFile(executable, [...prefixArgs, 'client'], {
        timeout: timeoutMs, maxBuffer: maxReplyBytes, encoding: 'utf8', windowsHide: true,
        env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
      }, (error, output) => {
        if (error || !/^[^\r\n]+\n$/.test(output)) return reject(unavailable());
        let json: unknown;
        try { json = JSON.parse(output); } catch { return reject(unavailable()); }
        const parsed = response.safeParse(json);
        if (!parsed.success || parsed.data.id !== id) return reject(unavailable());
        if (!parsed.data.ok) {
          const { status, retryAt } = parsed.data.error;
          return reject(status === undefined ? unavailable() : new ForgeTransportError(status, retryAt));
        }
        const result = schema.safeParse(parsed.data.result);
        if (!result.success) return reject(unavailable());
        done(result.data);
      });
      helper.stdin?.on('error', () => reject(unavailable()));
      helper.stdin?.end(JSON.stringify({ version: 1, id, method, params }) + '\n');
    });
  }
  return {
    beginConnect: request => call('beginConnect', request, started),
    connectionStatus: request => call('connectionStatus', request, status),
    listRepositories: request => call('listRepositories', request, inventory),
    readPull: request => call('readPull', request, pull),
    async readChecks(request) { return await call('readChecks', request, checks) ?? undefined; },
  };
}

/** The operator enables Serve after installing the reviewed service and client under Program Files. */
export function openWindowsForgeClient() {
  if (process.platform !== 'win32' || process.env.HARNESS_FORGE_ENABLE !== '1') return;
  const programFiles = process.env.ProgramW6432 ?? process.env.ProgramFiles;
  if (!programFiles || !win32.isAbsolute(programFiles)) return;
  const executable = win32.join(programFiles, 'HeadcountForge', 'HeadcountForge.exe');
  if (existsSync(executable)) return createWindowsForgeClient(executable);
}
