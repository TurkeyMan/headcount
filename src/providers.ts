// T-311: which account providers exist and which of them can run agent sessions.
// An account's provider names its credential and model catalogue. Runtime eligibility is derived from it here, once,
// so default/automatic selection and every explicit account write share the same rule.

export const PROVIDERS = ['claude', 'codex', 'gemini'] as const;
export type Provider = typeof PROVIDERS[number];
/** Providers the host has an agent runtime for. Sessions only ever run on these. */
export const RUNTIMES = ['claude', 'codex'] as const;
export type Runtime = typeof RUNTIMES[number];

export const isRuntime = (provider: string | null | undefined): provider is Runtime => provider === 'claude' || provider === 'codex';

export const PROVIDER_LABEL: Record<Provider, string> = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini' };

/** Why an account of this provider cannot run sessions, or null when it can. */
export function noRuntimeReason(provider: string): string | null {
  if (isRuntime(provider)) return null;
  return provider === 'gemini'
    ? 'Gemini accounts list models and usage only; the harness has no Gemini agent runtime yet'
    : `the harness has no agent runtime for provider ${provider}`;
}

const CLAUDE_NAMES = /^(claude|opus|sonnet|haiku|fable)/i;
// Google's model families served by the Gemini API. Used only to keep these IDs out of Codex's naming fallback;
// Gemini choices themselves are checked against the account's reported catalogue.
const GEMINI_NAMES = /^(models\/)?(gemini|gemma|learnlm)/i;

/** Whether a model name could belong to a provider. Claude models are named claude-* etc.; Gemini-family IDs are Gemini's; anything else is taken to be Codex's. */
export function modelFits(provider: string, model: string | null | undefined): boolean {
  if (!model) return true;
  if (provider === 'claude') return CLAUDE_NAMES.test(model);
  if (provider === 'gemini') return GEMINI_NAMES.test(model);
  return !CLAUDE_NAMES.test(model) && !GEMINI_NAMES.test(model);
}

/** The provider a bare model name implies when no catalogue names it, or undefined. */
export function providerByName(model: string): Provider | undefined {
  if (CLAUDE_NAMES.test(model)) return 'claude';
  if (GEMINI_NAMES.test(model)) return 'gemini';
  if (/^(gpt|o\d|codex)/i.test(model)) return 'codex';
  return undefined;
}
