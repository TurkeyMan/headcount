import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Account } from './harness.ts';
import { canonicalIfAvailable } from './worker-workdirs.ts';

export const IMPORT_PROFILE_CHANGED = 'The native account profile changed. Reload the external session list and reimport the session.';

/** The on-disk store an account's native client reads: its config directory or the client's default. */
export function nativeProfileDir(account: Account): string {
  const userHome = homedir();
  return account.kind === 'config_dir' ? account.value
    : account.provider === 'claude' ? process.env.CLAUDE_CONFIG_DIR || join(userHome, '.claude')
    : account.provider === 'codex' ? process.env.CODEX_HOME || join(userHome, '.codex')
    : join(userHome, '.gemini');
}

/** Bind the account and effective on-disk store without retaining login material. */
export function nativeSessionProfile(account: Account): string {
  const profile = nativeProfileDir(account);
  const canonical = canonicalIfAvailable(profile) ?? resolve(profile);
  let directory: string | null = null;
  try {
    const stat = statSync(canonical, { bigint: true });
    if (stat.isDirectory()) directory = `${stat.dev}:${stat.ino}`;
  } catch { /* the runtime can report an unavailable profile */ }
  const path = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
  return createHash('sha256').update(JSON.stringify([account.id, account.provider, account.kind, path, directory])).digest('hex');
}
