// Destination state is independent of mounted views. No network or company discovery here.
export function destinationKey(company, d) {
  if (!company?.id || !d?.id || !['worker', 'conversation'].includes(d.kind)) throw new Error('Explicit company and destination required');
  const view = d.kind === 'worker' ? d.view || 'chat' : 'chat';
  if (!['chat', 'session'].includes(view)) throw new Error('Unknown destination view');
  return JSON.stringify([company.id, d.kind, d.id, view, view === 'session' ? d.sessionId || '' : '']);
}
export function draftIdentity(d) {
  if (d.kind === 'conversation') return 'conv:' + d.id;
  if (d.view === 'session') {
    if (!d.sessionId) throw new Error('Session input requires an explicit session');
    return 'session:' + d.sessionId;
  }
  return 'dm:' + d.id;
}
// Retain an exact-command digest without duplicating encoded attachment payloads.
// A runtime without WebCrypto retains a private literal fingerprint instead.
async function commandFingerprint(command, hash = true) {
  const json = JSON.stringify(command);
  if (hash) {
    try {
      const bytes = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(json));
      return 'sha256:' + Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2,'0')).join('');
    } catch {}
  }
  return 'json:' + json;
}
export function createDestinationStore({storage, legacyCompanyId} = {}) {
  const drafts = new Map(), outcomes = [], listeners = new Set(), recoveries = new Map(), stateListeners = new Set();
  const notify = () => { for (const fn of stateListeners) { try { fn(); } catch {} } };
  const recoveryKey = origin => JSON.stringify([origin.companyId, origin.key]);
  const get = key => { try { return storage?.getItem(key); } catch { return null; } };
  const put = (key, value) => { try { storage?.setItem(key, value); } catch {} };
  function draft(company, destination) {
    const identity = draftIdentity(destination), key = JSON.stringify([company.id, identity]);
    if (!drafts.has(key)) {
      const storageKey = 'harness:draft:company:' + key;
      let text = get(storageKey);
      // Only the explicitly bound original home may import legacy text; never guess a home ID.
      if (text === null && company.id === legacyCompanyId) {
        text = get('harness:draft:' + identity) || '';
        put(storageKey, text);
      }
      const state = {text: text || '', revision: 0, files: [], busy: false, uncertain: null, error: '', conversation: null};
      const views = new Set();
      const changed = () => { for (const view of views) { try { view(); } catch {} } };
      drafts.set(key, {
        state,
        subscribe(fn) { views.add(fn); return () => views.delete(fn); },
        changed,
        setText(value) { state.text = value; state.revision++; put(storageKey, value); changed(); },
        // State is intentionally page-local, including File references and preview URLs.
        async submit(write, encode = async files => files, attempt) {
          if (state.busy || state.uncertain || (!state.text.trim() && !state.files.length)) return false;
          const revision = state.revision, text = state.text.trim(), files = [...state.files];
          const complete = result => {
            if (result) state.conversation = result;
            for (const file of files) {
              const index = state.files.indexOf(file);
              if (index >= 0) { state.files.splice(index,1); if (file.url) globalThis.URL?.revokeObjectURL(file.url); }
            }
            if (state.revision === revision) this.setText('');
          };
          state.busy = true; state.error = ''; changed();
          try {
            const result = await write(text, await encode(files), state.conversation);
            complete(result);
            return true;
          } catch (error) {
            state.error = error.message;
            if (error.code === 'OUTCOME_UNKNOWN') {
              const observation = error.observation;
              // Only a matching dispatch may own this submitted snapshot. An older
              // adapter interlock must never clear text/files from a later attempt.
              const origin = attempt?.origin;
              const command = attempt?.command?.();
              const owned = origin && observation && Number.isInteger(attempt?.operationFloor?.()) && observation.operation > attempt.operationFloor() &&
                JSON.stringify(observation.origin) === JSON.stringify(origin) &&
                JSON.stringify(observation.command) === JSON.stringify(command);
              const summary = {origin: structuredClone(origin || observation?.origin),
                operation: observation?.operation, commandName: observation?.command?.name, reconcilable: Boolean(observation?.serverOrigin), owned: Boolean(owned)};
              const fingerprint = await commandFingerprint(observation?.command);
              state.uncertain = summary;
              if (summary.origin) recoveries.set(recoveryKey(summary.origin), {summary, originFingerprint: JSON.stringify(observation?.origin), commandFingerprint: fingerprint, state, changed, complete, promise: null});
              notify();
            }
            throw error;
          }
          finally { state.busy = false; changed(); }
        },
      });
    }
    return drafts.get(key);
  }
  function report(origin, status, message) {
    const outcome = Object.freeze({origin: Object.freeze({...origin}), status, message: String(message), at: Date.now()});
    outcomes.push(outcome); for (const listener of listeners) { try { listener(outcome); } catch {} }
    return outcome;
  }
  async function reconcile(origin, transport) {
    const recovery = recoveries.get(recoveryKey(origin));
    if (!recovery) throw new Error('No uncertain write for this origin');
    if (recovery.promise) return recovery.promise;
    const {summary, state, changed, complete} = recovery;
    const matches = o => recoveryKey(o.origin) === recoveryKey(summary.origin) && o.operation === summary.operation && JSON.stringify(o.origin) === recovery.originFingerprint && o.command?.name === summary.commandName;
    recovery.promise = Promise.resolve().then(async () => {
      try {
        let observation = transport.observations().find(matches);
        if (!observation || await commandFingerprint(observation.command, recovery.commandFingerprint.startsWith('sha256:')) !== recovery.commandFingerprint) throw new Error('Matching operation unavailable; do not resend');
        summary.reconcilable = Boolean(observation.serverOrigin);
        if (observation.state === 'pending') throw new Error('Write still pending; do not resend');
        if (observation.state === 'unknown') {
          if (!observation.serverOrigin) throw new Error('Acknowledgement unavailable; outcome cannot be checked. Do not resend.');
          try { await transport.reconcile(summary.origin); }
          catch (error) { if (error.code !== 'TOOL_REJECTED') throw error; }
          observation = transport.observations().find(matches);
          if (observation && await commandFingerprint(observation.command, recovery.commandFingerprint.startsWith('sha256:')) !== recovery.commandFingerprint) throw new Error('Matching operation unavailable; do not resend');
        }
        if (!observation || !['succeeded','failed'].includes(observation.state)) throw new Error('Outcome still unknown; do not resend');
        if (observation.state === 'succeeded' && summary.owned) {
          let conversation = null;
          if (observation.command.name === 'conv_open') {
            const match = /^Opened (C-[1-9]\d*)$/.exec(String(observation.value));
            if (!match) throw new Error('Unrecognized conversation result; do not resend');
            conversation = match[1];
          }
          complete(conversation);
        }
        // If the interlock belonged to an earlier dispatch, preserve this draft.
        state.uncertain = null;
        state.error = observation.state === 'failed' ? observation.error || 'Write rejected' : '';
        recoveries.delete(recoveryKey(summary.origin));
        report(summary.origin, observation.state === 'succeeded' ? 'success' : 'error', observation.state === 'succeeded' ? (summary.owned ? 'Write confirmed' : 'Earlier write confirmed; current draft retained') : state.error);
        return observation.state;
      } catch (error) { state.error = error.message; throw error; }
      finally { recovery.promise = null; summary.checking = false; changed(); notify(); }
    });
    summary.checking = true; changed(); notify();
    return recovery.promise;
  }
  return {draft, report, reconcile,
    uncertainties: () => [...recoveries.values()].map(r => ({...structuredClone(r.summary), checking: Boolean(r.promise)})),
    subscribeState(fn) { stateListeners.add(fn); return () => stateListeners.delete(fn); },
    outcomes: () => Object.freeze([...outcomes]), subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }};
}
