import type { AccountUsage } from './accounts.ts';
import type { Harness } from './harness.ts';
import { isRunnable } from './providers.ts';
import { agyBucket, agyModelBucket, signInKey } from './agy-accounts.ts';

/** An Antigravity sign-in: one agy session per conversation, whose model and effort are settings of that session. */
export const isAgySignIn = (a: { provider: string; kind: string }) => a.provider === 'gemini' && a.kind !== 'api_key_env';

/**
 * Marks combined IDs that an agy catalogue also offers as a base model plus effort ("gemini-4-neon-high" when
 * "gemini-4-neon" lists "high"), so pickers show the base model with an effort slider instead. Only exact pairs in the same
 * catalogue are marked: a combined ID with no matching base and level stays an ordinary model. The catalogue keeps every
 * ID, so a saved combined ID still resolves and runs with its own effort.
 */
export function markAgyAliases(models: AccountUsage['models']): AccountUsage['models'] {
  const levels = new Map(models.filter(m => m.effort_levels?.length).map(m => [m.id, m.effort_levels!]));
  return models.map(m => {
    if (m.effort_levels?.length) return m;
    for (const [base, efforts] of levels) for (const effort of efforts)
      if (m.id === `${base}-${effort}`) return { ...m, alias_of: { model: base, effort } };
    return m;
  });
}

/** Cached account catalogues only: opening the picker never probes a provider. Only accounts sessions can run on are offered (T-311). */
export function modelOptions(h: Harness, at = Date.now()) {
  const since = new Date(at - 7 * 86400_000).toISOString();
  const usage = h.db.all<{ runtime: string; model: string; account_id: number | null; uses: number }>(
    `SELECT runtime, model, account_id, COUNT(*) uses FROM ledger
      WHERE at>=? AND at<=? AND model IS NOT NULL
      GROUP BY runtime, model, account_id ORDER BY MAX(at) DESC, account_id, model`, since, new Date(at).toISOString());
  const counts = new Map<string, number>();
  for (const row of usage) {
    const key = `${row.runtime}:${row.model}`;
    counts.set(key, (counts.get(key) ?? 0) + row.uses);
  }
  const models = new Map<string, { id: string; name: string; provider: string; accounts: string[]; uses: number; effort_by_account?: Record<string, string[]> }>();
  const accounts = h.accounts().filter(account => isRunnable(account));
  const accountsById = new Map(accounts.map(account => [account.id, account]));
  for (const a of accounts) {
    for (const m of h.accountView(a).usage?.models ?? []) {
      // Redundant on this account only: another account may offer the same combined ID as its only form of that model.
      if (!m.id || m.alias_of) continue;
      const key = `${a.provider}:${m.id}`;
      const row = models.get(key) ?? { id: m.id, name: m.name || m.id, provider: a.provider, accounts: [], uses: counts.get(key) ?? 0 };
      if (!row.accounts.includes(a.name)) row.accounts.push(a.name);
      if (m.effort_levels?.length) (row.effort_by_account ??= {})[a.name] = m.effort_levels;
      models.set(key, row);
    }
  }
  const recentPairs = usage.flatMap(({ account_id, model, runtime }) => {
    if (account_id == null) return [];
    let account = accountsById.get(account_id);
    if (account && isAgySignIn(account) && agyBucket(account) !== agyModelBucket(model, h.accountView(account).usage ?? undefined)) {
      const primaryId = account.parent_account_id ?? account.id;
      account = accounts.find(a => (a.parent_account_id ?? a.id) === primaryId && models.get(`${runtime}:${model}`)?.accounts.includes(a.name));
    }
    return account?.provider === runtime && models.get(`${runtime}:${model}`)?.accounts.includes(account.name)
      ? [{ account_id: account.id, model }] : [];
  });
  // Accounts where a model or effort change keeps the session: the change dialog offers no swap or handover choice there.
  const agy = accounts.filter(isAgySignIn);
  const agySessions = Object.fromEntries(agy.map(a => [a.name, agy.filter(b => signInKey(a) === signInKey(b)).map(b => b.name)]));
  return { since, recentPairs, agy_accounts: agy.map(a => a.name), agy_same_sign_in: agySessions,
    models: [...models.values()].sort((a, b) => b.uses - a.uses || a.id.localeCompare(b.id) || a.provider.localeCompare(b.provider)) };
}
