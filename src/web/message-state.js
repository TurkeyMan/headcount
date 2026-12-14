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
/**
 * storageKey(company, identity) optionally maps a draft to a caller-owned storage key, so another composer on the
 * page that uses the same key shares the stored text. Stored text is then authoritative: a view re-reads it when it
 * mounts, and a completed send clears it only while it still holds exactly the submitted text.
 */
export function createDestinationStore({storage, legacyCompanyId, storageKey: mapKey} = {}) {
  const drafts = new Map(), outcomes = [], listeners = new Set(), recoveries = new Map(), stateListeners = new Set();
  const notify = () => { for (const fn of stateListeners) { try { fn(); } catch {} } };
  const recoveryKey = origin => JSON.stringify([origin.companyId, origin.key]);
  // undefined: storage unavailable. null: no stored draft.
  const get = key => { try { return storage ? storage.getItem(key) : undefined; } catch { return undefined; } };
  const put = (key, value) => { try { storage?.setItem(key, value); } catch {} };
  function draft(company, destination, knownIdentity) {
    const identity = knownIdentity ?? draftIdentity(destination), key = JSON.stringify([company.id, identity]);
    if (!drafts.has(key)) {
      const shared = typeof mapKey === 'function';
      const storageKey = shared ? mapKey(company, identity) : 'harness:draft:company:' + key;
      let text = get(storageKey);
      // Only the explicitly bound original home may import legacy text; never guess a home ID.
      if (!shared && text === null && company.id === legacyCompanyId) {
        text = get('harness:draft:' + identity) || '';
        put(storageKey, text);
      }
      const state = {text: text || '', revision: 0, files: [], busy: false, uncertain: null, error: '', conversation: null};
      const views = new Set();
      const changed = () => { for (const view of views) { try { view(); } catch {} } };
      // Adopt text another composer stored under the shared key. Never while a send holds a snapshot.
      const adopt = () => {
        if (!shared || state.busy) return;
        const stored = get(storageKey);
        if (stored === undefined) return;
        if ((stored ?? '') !== state.text) { state.text = stored ?? ''; state.revision++; }
      };
      drafts.set(key, {
        state,
        subscribe(fn) { adopt(); views.add(fn); return () => views.delete(fn); },
        changed,
        setText(value) { state.text = value; state.revision++; put(storageKey, value); changed(); },
        // State is intentionally page-local, including File references and preview URLs.
        async submit(write, encode = async files => files, attempt) {
          if (state.busy || state.uncertain || (!state.text.trim() && !state.files.length)) return false;
          const seen = state.revision; adopt();
          // Never send text the person has not seen: show the newer stored draft instead.
          if (state.revision !== seen) { state.error = 'This draft was changed in another view. Check it, then send again.'; changed(); return false; }
          const revision = state.revision, raw = state.text, text = raw.trim(), files = [...state.files];
          const complete = result => {
            if (result) state.conversation = result;
            for (const file of files) {
              const index = state.files.indexOf(file);
              if (index >= 0) { state.files.splice(index,1); if (file.url) globalThis.URL?.revokeObjectURL(file.url); }
            }
            if (state.revision !== revision) return;
            // A shared key may have been rewritten by another composer during the send: keep that newer text.
            const stored = shared ? get(storageKey) : raw;
            if (stored === undefined || (stored ?? '') === raw) this.setText('');
            else { state.text = stored ?? ''; state.revision++; changed(); }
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
              // A caller-journalled write (no transport observation) is released only through release(journal.id).
              const journal = !observation && typeof error.journal?.id === 'string' ? Object.freeze({id: error.journal.id, href: String(error.journal.href || '')}) : null;
              if (journal) summary.journal = journal;
              const fingerprint = await commandFingerprint(observation?.command);
              state.uncertain = summary;
              if (summary.origin && !journal) recoveries.set(recoveryKey(summary.origin), {summary, originFingerprint: JSON.stringify(observation?.origin), commandFingerprint: fingerprint, state, changed, complete, promise: null});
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
  /** Clears only the composer lock bound to this exact journal entry, after the caller has removed that entry. */
  function release(journalId) {
    let released = 0;
    for (const entry of drafts.values()) {
      if (entry.state.uncertain?.journal?.id !== journalId) continue;
      entry.state.uncertain = null; entry.state.error = ''; released++; entry.changed();
    }
    return released;
  }
  /**
   * Restores a lock from the caller's durable journal (e.g. after a reload): the composer for this company and draft
   * identity stays locked until release(journal.id). Idempotent; never resends and never clears an existing lock.
   */
  function lock(company, identity, journal, message) {
    if (typeof journal?.id !== 'string' || !/^(dm|conv):/.test(identity)) return false;
    const entry = draft(company, null, identity), state = entry.state;
    if (state.uncertain) return state.uncertain.journal?.id === journal.id;
    state.uncertain = {origin: null, owned: false, reconcilable: false, journal: Object.freeze({id: journal.id, href: String(journal.href || '')})};
    state.error = String(message || 'Outcome unknown. It was not resent; check before trying again.');
    entry.changed();
    return true;
  }
  const journalled = () => [...drafts.values()].map(entry => entry.state.uncertain?.journal?.id).filter(Boolean);
  return {draft, report, reconcile, release, lock, journalled,
    uncertainties: () => [...recoveries.values()].map(r => ({...structuredClone(r.summary), checking: Boolean(r.promise)})),
    subscribeState(fn) { stateListeners.add(fn); return () => stateListeners.delete(fn); },
    outcomes: () => Object.freeze([...outcomes]), subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }};
}
