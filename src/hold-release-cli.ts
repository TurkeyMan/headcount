// T-291: `harness hold-release [S-n] [--port N]`. The terminal entry point for releasing a recovery hold.
// It never changes recovery state itself: it forwards to the loopback Serve whose Host owns this home, which acts as its own
// trusted local operator (not as `--as`). It refuses unless that Serve reports this exact home, and it releases only after
// the operator, at an interactive terminal, has seen the preview and typed the attestation for that session.
// The prompt guards this path only; it does not authenticate the caller of the Serve's tool route (D-152 limit, T-294).

export type Transport = (args: Record<string, unknown>) => Promise<any>;
export type Prompt = (question: string) => Promise<string>;

/** POST to the Serve's tool route on loopback. Errors from the Serve come back as its message. */
export const serveTransport = (port: number): Transport => async args => {
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${port}/api/tool/host_hold_release`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args) });
  } catch (error) {
    throw new Error(`No Serve answered on 127.0.0.1:${port} (${(error as Error).message}). Releasing a hold needs the running Serve that owns this home; pass --port if it uses another port.`);
  }
  const body = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` })) as { ok: boolean; result?: any; error?: string };
  if (!body.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body.result;
};

const line = (label: string, value: unknown) => `  ${label.padEnd(18)} ${value}`;

export async function holdRelease(o: { session?: string; localHome: string; localCompany: string; transport: Transport; prompt?: Prompt;
  out: (text: string) => void }): Promise<'listed' | 'not_held' | 'released' | 'already_released' | 'cancelled'> {
  const sameHome = (r: { company?: string; home?: string }) => {
    if (r.company !== o.localCompany || r.home !== o.localHome)
      throw new Error(`The Serve on this port owns another home (${r.home ?? 'unknown'}), not ${o.localHome}. Nothing was changed.`);
  };
  if (o.session === undefined) {
    const r = await o.transport({});
    sameHome(r);
    o.out(r.holds.length ? `Recovery holds in ${r.home}:` : `No recovery holds in ${r.home}.`);
    for (const x of r.holds) o.out(line(x.session, `${x.staff ?? '?'} ${x.kind}, ${x.claims} claim(s), held ${x.held_at} (${x.proof})`));
    return 'listed';
  }
  const p = await o.transport({ session: o.session });
  sameHome(p);
  if (p.status === 'not_held') {
    o.out(`${p.session} is not held.${p.last_release ? ` Last release: ${p.last_release.released_at} by ${p.last_release.by} (${p.last_release.transition}).` : ''}`);
    return 'not_held';
  }
  o.out([`Recovery hold on ${p.session} (${p.staff}, session ${p.session_status}) in ${p.home}`,
    line('held', `${p.hold.held_at}, proof ${p.hold.proof}`), line('reason', p.hold.reason),
    line('unresolved claims', p.unresolved_claims), line('release would', p.effect),
    line('diagnostics', `${p.diagnostics.status} (${p.diagnostics.scope})`),
    ...p.diagnostics.notes.map((n: string) => line('', n)),
    '', `Risk: ${p.risk}`, `Acting as the Serve operator ${p.operator}.`].join('\n'));
  if (!p.can_release) { o.out('A prior runtime is known to be active: the hold stays.'); return 'cancelled'; }
  if (!o.prompt) throw new Error('Releasing needs an interactive terminal to confirm. Nothing was changed.');
  const expected = `release ${p.session}`;
  const typed = (await o.prompt(`To attest that you know of no surviving runtime of the previous host for ${p.session}, type "${expected}": `)).trim();
  if (typed !== expected) { o.out('Not confirmed. Nothing was changed.'); return 'cancelled'; }
  const method = (await o.prompt('How did you establish it? [checked/rebooted]: ')).trim().toLowerCase();
  if (method !== 'checked' && method !== 'rebooted') { o.out('Answer "checked" or "rebooted". Nothing was changed.'); return 'cancelled'; }
  const note = (await o.prompt('Note for the audit record (optional): ')).trim();
  const r = await o.transport({ session: o.session, confirm: { owner_nonce: p.hold.owner_nonce, token: p.token, method,
    no_surviving_runtime_known: true, ...(note ? { note } : {}) } });
  o.out(`${r.status === 'released' ? 'Released' : 'Already released'} ${r.session}: ${r.transition} (by ${r.by} at ${r.released_at}, release ${r.release}).`);
  return r.status;
}
