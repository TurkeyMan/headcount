import type { Harness } from '../../src/harness.ts';

/** A signed-in provider catalog for tests that queue sessions without contacting a provider. */
export function seedModelCatalog(h: Harness, account: string, model: string, ...otherModels: string[]) {
  h.setAccountUsage(h.account(account).id, {
    ok: true, checked_at: new Date().toISOString(), default_model: model,
    models: [{ id: model, default: true }, ...otherModels.map(id => ({ id }))], windows: [],
  });
}
