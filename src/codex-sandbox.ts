/** The launcher supplies the default. A role can explicitly override it. */
export type CodexSandbox = 'confined' | 'full';
export function codexSandbox(value: unknown = process.env.HARNESS_CODEX_SANDBOX): CodexSandbox {
  if (value === undefined || value === '' || value === 'confined') return 'confined';
  if (value === 'full') return 'full';
  throw new Error('HARNESS_CODEX_SANDBOX must be confined or full');
}

export function roleCodexSandbox(role: CodexSandbox | null | undefined, fallback: CodexSandbox): CodexSandbox {
  return role ?? fallback;
}

export function codexSandboxNotice(mode: CodexSandbox): string {
  return mode === 'full'
    ? 'Codex sandbox: full (danger-full-access). Shells use the host process identity and its ordinary OS access, including files and credentials outside workdirs. Harness tool authorization remains separate. Managed policy can still restrict access.'
    : 'Codex sandbox: confined (workspace-write). Shell writes are restricted by the configured backend policy and workdirs.';
}
