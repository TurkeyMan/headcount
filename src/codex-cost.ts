// T-90: hypothetical repricing, never provider-reported cost or subscription quota.
export const CODEX_RATE_VERSION = '2026-12-12-v1';
const modelSource = (model: string) => `https://developers.openai.com/api/docs/models/${model}`;
// USD / million tokens, Standard, <=272K request input. Exact IDs only: no alias guesses.
export const CODEX_RATES: Readonly<Record<string, readonly [number, number, number]>> = Object.freeze({
  'gpt-6-astra': [10, 1, 50],
  'gpt-6.1-sol': [2, 0.1, 10],
  'gpt-6-sol': [2, 0.2, 10],
  'gpt-6.1-terra': [1, 0.05, 5],
  'gpt-6-luna': [0.1, 0.01, 0.5],
});

export type CostGroup = {
  model: string | null; turns: number; weight: number;
  tokens_in: number | null; tokens_out: number | null; cache_read: number | null;
  cache_write: number | null;
};

export function codexCostEstimate(groups: CostGroup[]) {
  let amount = 0, components = 0, covered = 0, unsupported = 0, missing = 0, writes = 0;
  const models = groups.map(g => {
    const rates = g.model && Object.hasOwn(CODEX_RATES, g.model) ? CODEX_RATES[g.model] : undefined;
    let subtotal = 0, known = 0;
    if (rates) {
      for (const [i, count] of [g.tokens_in, g.cache_read, g.tokens_out].entries()) {
        if (count != null && Number.isFinite(count) && count >= 0) {
          subtotal += count * rates[i] * g.weight / 1e6; known++;
        }
      }
      if (known) covered += g.turns;
      if (known < 3) missing += g.turns;
    } else unsupported += g.turns;
    components += known; amount += subtotal;
    if (g.cache_write != null && g.cache_write > 0) writes += g.cache_write * g.weight;
    return { model: g.model, turns: g.turns, usd: known ? subtotal : null,
      rates: rates ? { input: rates[0], cached_input: rates[1], output: rates[2] } : null,
      source: rates ? modelSource(g.model!) : null };
  });
  return {
    usd: components ? amount : null, partial: true, turns: groups.reduce((n, g) => n + g.turns, 0),
    covered_turns: covered, unsupported_turns: unsupported, missing_token_turns: missing,
    omitted_write_tokens: writes, models, rate_version: CODEX_RATE_VERSION,
    assumptions: 'Hypothetical repricing at 2026-12-12 Standard short-context API rates. Uncached input + cache reads + output only. Cache writes excluded: duration unknown; Codex zero writes may mean unreported. Request context size and processing tier unavailable; long-context/tier adjustments, regional premiums and tools excluded. Historical rates unverified. Not a bill, subscription charge, quota conversion or guaranteed lower bound.',
    subscription_source: 'https://learn.chatgpt.com/docs/pricing',
  };
}
