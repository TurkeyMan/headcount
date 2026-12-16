// Which account providers exist and which accounts can run agent sessions.
// An account's provider names its credential and model catalogue; whether it can run sessions depends on the provider and how
// the account signs in. The rule lives here, once, so default/automatic selection and every explicit account write share it.

export const PROVIDERS = ['claude', 'codex', 'gemini'] as const;
export type Provider = typeof PROVIDERS[number];
/** Providers the host has an agent runtime for. Gemini runs through the Antigravity CLI's ACP server (agy acp). */
export const RUNTIMES = ['claude', 'codex', 'gemini'] as const;
export type Runtime = typeof RUNTIMES[number];

export const isRuntime = (provider: string | null | undefined): provider is Runtime => (RUNTIMES as readonly string[]).includes(provider ?? '');

export const PROVIDER_LABEL: Record<Provider, string> = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini' };

type AccountLike = { provider: string; kind?: string | null };

/** Why this account cannot run sessions, or null when it can. A Gemini API key lists models only; agy sign-ins run agents. */
export function noRuntimeReason(account: AccountLike): string | null {
  if (!isRuntime(account.provider)) return `the harness has no agent runtime for provider ${account.provider}`;
  if (account.provider === 'gemini' && account.kind === 'api_key_env')
    return 'Gemini API-key accounts list models and usage only; register an Antigravity CLI (agy) sign-in to run agents';
  // Two different sign-ins have not yet been shown to stay apart, so only the machine's own agy sign-in runs.
  if (account.provider === 'gemini' && account.kind === 'config_dir')
    return "separate Antigravity profiles list models and usage only; they are not yet qualified to run agents. Use this machine's own agy sign-in";
  return null;
}

/** Whether this account can run agent sessions. */
export const isRunnable = (account: AccountLike) => noRuntimeReason(account) === null;

const CLAUDE_NAMES = /^(claude|opus|sonnet|haiku|fable)/i;
// Google's model families. Used to keep these IDs out of Codex's naming fallback; a Gemini account's own catalogue decides
// what it offers, which can include other vendors' models served through Antigravity.
const GEMINI_NAMES = /^(models\/)?(gemini|gemma|learnlm)/i;

/**
 * Whether a model could belong to an account of this provider. A Gemini account is keyed on its exact reported catalogue
 * when it has one (Antigravity also serves Claude models); otherwise, and for the other providers, the name decides:
 * Claude models are named claude-* etc.; Gemini-family IDs are Gemini's; anything else is taken to be Codex's.
 */
export function modelFits(provider: string, model: string | null | undefined, catalogue?: readonly string[] | null): boolean {
  if (!model) return true;
  if (provider === 'gemini') return catalogue?.length ? catalogue.includes(model) : GEMINI_NAMES.test(model);
  if (provider === 'claude') return CLAUDE_NAMES.test(model);
  return !CLAUDE_NAMES.test(model) && !GEMINI_NAMES.test(model);
}

/** The provider a bare model name implies when no catalogue names it, or undefined. */
export function providerByName(model: string): Provider | undefined {
  if (CLAUDE_NAMES.test(model)) return 'claude';
  if (GEMINI_NAMES.test(model)) return 'gemini';
  if (/^(gpt|o\d|codex)/i.test(model)) return 'codex';
  return undefined;
}
