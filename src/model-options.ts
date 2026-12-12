import type { Harness } from './harness.ts';

/** Cached account catalogues only: opening the picker never probes a provider. */
export function modelOptions(h: Harness, at = Date.now()) {
  const since = new Date(at - 7 * 86400_000).toISOString();
  const counts = h.db.all<{ runtime: string; model: string; uses: number }>(
    'SELECT runtime,model,COUNT(*) uses FROM ledger WHERE at>=? AND at<=? AND model IS NOT NULL GROUP BY runtime,model', since, new Date(at).toISOString());
  const models = new Map<string, { id: string; name: string; provider: string; accounts: string[]; uses: number }>();
  for (const a of h.accounts()) {
    for (const m of h.accountView(a).usage?.models ?? []) {
      if (!m.id) continue;
      const key = `${a.provider}:${m.id}`;
      const row = models.get(key) ?? { id: m.id, name: m.name || m.id, provider: a.provider, accounts: [],
        uses: counts.find(c => c.runtime === a.provider && c.model === m.id)?.uses ?? 0 };
      if (!row.accounts.includes(a.name)) row.accounts.push(a.name);
      models.set(key, row);
    }
  }
  return { since, models: [...models.values()].sort((a, b) => b.uses - a.uses || a.id.localeCompare(b.id) || a.provider.localeCompare(b.provider)) };
}
