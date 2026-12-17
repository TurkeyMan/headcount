// T-8 (C-14, C-842): network access per role. On by default; a role can remove it, never grant beyond the operator's ceiling.
import type { CodexSandbox } from './codex-sandbox.ts';

/** A coordinated (registered-company) provider turn carries no network setting: the role value is stored but not applied. */
export const NETWORK_NOT_APPLIED = 'Not applied: this company runs turns through a coordinated provider, which does not take the role network setting.';

/** The tools Claude Code reaches the network with by itself. Removed for Claude sessions whose role turns network off. */
export const CLAUDE_WEB_TOOLS = ['WebFetch', 'WebSearch'] as const;

export type NetworkAccess = {
  /** The role's setting: null inherits the default (on). */
  role: boolean | null;
  /** What the backend is told to allow this turn. */
  on: boolean;
  /** How far the host can enforce it on this backend. */
  enforced: 'sandbox' | 'web-tools' | 'none';
  /** One line for the worker card and the agent's turn notice. */
  label: string;
};

/**
 * Effective network for a turn. Codex: HARNESS_CODEX_NETWORK=off is the operator's ceiling (off for everyone); otherwise the role
 * decides, enforced by the confined sandbox and not at all in full access. Claude: native Windows has no Bash sandbox, so a role
 * set to off only removes Claude's web tools; shell commands keep the host's network.
 */
export function effectiveNetwork(o: { role: number | null | undefined; runtime: string | null | undefined; codexSandbox: CodexSandbox;
  codexNetworkEnv: boolean; geminiFullAccess?: boolean }): NetworkAccess {
  const role = o.role == null ? null : o.role !== 0;
  if (o.runtime === 'codex') {
    if (o.codexSandbox === 'full')
      return { role, on: true, enforced: 'none', label: role === false ? 'Network on: full access, role setting not enforced' : 'Network on (full access)' };
    if (!o.codexNetworkEnv) return { role, on: false, enforced: 'sandbox', label: 'Network off (operator setting)' };
    return role === false
      ? { role, on: false, enforced: 'sandbox', label: 'Network off (role)' }
      : { role, on: true, enforced: 'sandbox', label: 'Network on' };
  }
  // agy 1.5.32 can search the web without going through ACP, and Full access shell commands use the host network.
  if (o.runtime === 'gemini') {
    const label = o.geminiFullAccess
      ? 'Gemini Full access: shell uses the host network; agy may auto-approve web searches'
      : 'Gemini Confined: native tool requests denied; agy may auto-approve web searches';
    return { role, on: role !== false, enforced: 'none', label };
  }
  return role === false
    ? { role, on: false, enforced: 'web-tools', label: 'Web tools off (role); shell network not enforced on Claude' }
    : { role, on: true, enforced: 'web-tools', label: 'Network on' };
}

/** The line the agent sees when its network differs from what it was last told: a session's first turn hears only of a
 *  restriction (plain "Network on" is what every agent assumes), later turns hear of any change once. Undefined: nothing to say. */
export function networkNotice(told: string | null | undefined, now: NetworkAccess): string | undefined {
  if (told === now.label || (told == null && now.label === 'Network on')) return undefined;
  return `[Host] Network access for this session: ${now.label}.`;
}
