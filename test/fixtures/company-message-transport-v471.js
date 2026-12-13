// Opt-in injected adapter. No identity discovery, default mount or automatic write retry.
const copy = value => structuredClone(value);
const states = new WeakMap();
// Owned by the application, not a pane/view. Reuse across adapter recreation and ABA.
export function createCompanyMessageState() {
  const state = Object.freeze({});
  states.set(state, { observations: new Map(), next: 0 });
  return state;
}
const fields = ['company', 'companyLabel', 'registryRevision', 'principal', 'request'];
const sameOrigin = (a, b) => fields.every(key => a?.[key] === b?.[key]);
const abort = signal => { if (signal?.aborted) throw new DOMException('Read aborted', 'AbortError'); };
function capture(origin) {
  if (!origin || typeof origin.companyId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(origin.companyId)
    || typeof origin.companyName !== 'string' || typeof origin.key !== 'string' || !origin.key
    || !origin.destination || typeof origin.destination !== 'object') throw Error('Complete UI origin required');
  const value = copy(origin);
  Object.freeze(value.destination);
  return Object.freeze(value);
}

// request is the trusted same-origin/credential closure; no fetch/global identity fallback.
export function createCompanyMessageHttpTransport({ state, request }) {
  if (typeof request !== 'function') throw Error('Trusted request adapter required');
  return createCompanyMessageTransport({ state,
    readResource: (company, path, signal) => request({ method: 'GET', path: `/api/companies/${company}/pane/${path}`, signal }),
    submitAction: (company, command) => request({ method: 'POST', path: `/api/companies/${company}/actions`, body: command }),
    readOutcomes: () => request({ method: 'GET', path: '/api/outcomes' }),
  });
}
function resource(path) {
  if (typeof path !== 'string' || !/^(?:staff\/[\w-]+|conversation\/C-[1-9]\d*|session\/S-[1-9]\d*\/log\?tail=400)$/.test(path))
    throw Error('Unsupported pane resource');
  return path;
}
function tagged(code, message, observation) {
  const error = new Error(message);
  error.code = code; error.observation = copy(observation);
  return error;
}

// The injected callbacks must use a trusted credential closure and current server authorization.
// submitAction -> {origin}; readOutcomes -> {outcomes}; readResource -> {company,value}.
// This is deliberately not mounted into the current busy/error-only pane renderer.
export function createCompanyMessageTransport({ state, readResource, submitAction, readOutcomes }) {
  if (![readResource, submitAction, readOutcomes].every(fn => typeof fn === 'function'))
    throw Error('All trusted transport adapters required');
  const retained = states.get(state);
  if (!retained) throw Error('Application-owned uncertainty state required');
  const { observations } = retained;
  const keyOf = ui => JSON.stringify([ui.companyId, ui.key]);
  async function finish(observation) {
    const response = await readOutcomes();
    if (!Array.isArray(response?.outcomes)) throw Error('Invalid outcome response');
    const matches = response.outcomes.filter(value => sameOrigin(value, observation.serverOrigin));
    if (matches.length !== 1 || typeof matches[0].ok !== 'boolean') throw Error('Outcome unavailable');
    const outcome = matches[0];
    if (outcome.ok) {
      observation.state = 'succeeded'; observation.value = copy(outcome.value);
      return copy(outcome.value);
    }
    if (typeof outcome.error !== 'string') throw Error('Invalid failure outcome');
    observation.state = 'failed'; observation.error = outcome.error;
    throw tagged('TOOL_REJECTED', outcome.error, observation);
  }
  return {
    async read(origin, path, signal) {
      const ui = capture(origin), allowed = resource(path);
      abort(signal);
      const response = await readResource(ui.companyId, allowed, signal);
      abort(signal);
      if (response?.company !== ui.companyId) throw Error('Resource company mismatch');
      return copy(response.value);
    },
    async write(origin, name, args) {
      const ui = capture(origin), key = keyOf(ui);
      if (!['conv_open', 'conv_post', 'session_input'].includes(name)) throw Error('Unsupported pane command');
      const prior = observations.get(key);
      if (prior && ['pending', 'unknown'].includes(prior.state))
        throw tagged('OUTCOME_UNKNOWN', 'Origin has an unresolved write; do not resend', prior);
      const command = copy({ name, args });
      const observation = { origin: ui, operation: ++retained.next, command: copy(command), state: 'pending' };
      observations.set(key, observation);
      try {
        // Never inherit a read/navigation AbortSignal for an accepted mutation.
        const response = await submitAction(ui.companyId, command);
        const server = response?.origin;
        if (!server || fields.some(field => typeof server[field] !== 'string' || !server[field])
          || server.company !== ui.companyId) throw Error('Invalid action acknowledgement');
        observation.serverOrigin = Object.freeze(copy(server));
        return await finish(observation);
      } catch (error) {
        if (observation.state === 'failed') throw error;
        observation.state = 'unknown';
        throw tagged('OUTCOME_UNKNOWN', 'Write outcome unknown; do not resend', observation);
      }
    },
    // Read-only reconciliation never re-executes a command. Lost acknowledgements stay unknown.
    async reconcile(origin) {
      const ui = capture(origin), observation = observations.get(keyOf(ui));
      if (!observation || observation.state !== 'unknown' || !observation.serverOrigin)
        throw Error('No reconcilable origin');
      try { return await finish(observation); }
      catch (error) {
        if (observation.state === 'failed') throw error;
        throw tagged('OUTCOME_UNKNOWN', 'Write outcome still unknown; do not resend', observation);
      }
    },
    observations: () => [...observations.values()].map(copy),
  };
}
