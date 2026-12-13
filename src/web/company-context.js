// Fixture seam only. No URLs, credentials, global storage or production transport.
// Adapter: read(id, request, signal), write(id, command), subscribe(id, emit).
// Values crossing the seam must be structured-cloneable data.
export function createCompanyContext(companies, adapter) {
  const registry = new Map();
  for (const company of companies) {
    if (typeof company.id !== 'string' || !company.id || typeof company.name !== 'string' || registry.has(company.id)) throw new Error('Invalid company registry');
    registry.set(company.id, Object.freeze({ id: company.id, name: company.name }));
  }
  const states = new Map();
  const listeners = new Set();
  let active = null, epoch = 0, abort = null, unsubscribe = null;
  const clone = value => structuredClone(value);
  const snapshot = () => active === null ? null : clone({ company: registry.get(active), ...states.get(active) });
  const notify = () => { for (const listener of listeners) listener(snapshot()); };
  const capture = () => {
    if (active === null) throw new Error('No company selected');
    return { id: active, epoch, signal: abort.signal };
  };
  const current = token => active === token.id && epoch === token.epoch;
  const context = {
    companies: () => [...registry.values()].map(clone),
    snapshot,
    observe(listener) { listeners.add(listener); listener(snapshot()); return () => listeners.delete(listener); },
    select(id) {
      // Invalidate before cleanup: even a callback emitted by unsubscribe is stale.
      ++epoch;
      active = null;
      abort?.abort();
      const cleanup = unsubscribe;
      unsubscribe = null;
      try { cleanup?.(); } catch (error) { notify(); throw error; }
      if (!registry.has(id)) { notify(); throw new Error('Unknown company'); }
      active = id;
      abort = new AbortController();
      if (!states.has(id)) states.set(id, { route: '', drafts: {}, cache: {}, event: null });
      const token = capture();
      try {
        unsubscribe = adapter.subscribe(id, event => {
          if (!current(token)) return;
          states.get(id).event = clone(event);
          notify();
        });
      } catch (error) { ++epoch; active = null; abort.abort(); notify(); throw error; }
      notify();
    },
    route(value) { const { id } = capture(); states.get(id).route = String(value); notify(); },
    draft(key, value) {
      const { id } = capture();
      Object.defineProperty(states.get(id).drafts, key, { value: clone(value), writable: true, configurable: true, enumerable: true });
      notify();
    },
    async read(key, request) {
      const token = capture();
      try {
        const value = await adapter.read(token.id, clone(request), token.signal);
        if (!current(token)) return { stale: true };
        Object.defineProperty(states.get(token.id).cache, key, { value: clone(value), writable: true, configurable: true, enumerable: true });
        notify();
        return { stale: false, value: clone(value) };
      } catch (error) { if (!current(token)) return { stale: true }; throw error; }
    },
    // Bind at action creation, so a delayed confirmation cannot retarget a write.
    action(command) {
      const token = capture();
      const payload = clone(command);
      return async () => {
        try {
          const value = await adapter.write(token.id, clone(payload));
          // Never place a mutation response in another activation's view.
          return current(token) ? { stale: false, value: clone(value) } : { stale: true };
        } catch (error) { if (!current(token)) return { stale: true }; throw error; }
      };
    },
    dispose() {
      ++epoch; active = null; abort?.abort();
      const cleanup = unsubscribe; unsubscribe = null;
      try { cleanup?.(); } finally { notify(); listeners.clear(); }
    },
  };
  return context;
}
