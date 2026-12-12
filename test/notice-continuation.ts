// Model-free delivery contract: no host, database, provider or scheduler is started.
import assert from 'node:assert/strict';
import { deliveryText, afterTurn, LAZY_TYPES, QUIET_TYPES } from '../src/host.ts';

let cases = 0;
for (const urgent of [0, 1]) {
  for (const body of [
    'Coordination complete; continue implementation of T-114.',
    'Wait for approval before deployment.',
    'Stop: T-114 is cancelled.',
    'Waiting on reviewer; no changes requested.',
    'Landed: unrelated ticket, for awareness.',
  ]) {
    const notice = { urgent, body, type: 'conv.message', entity_id: 1 };
    const idle = deliveryText([notice], false, 7);
    assert.ok(idle.includes(`1. ${urgent ? '(URGENT) ' : ''}${body}`));
    assert.match(idle, /continue your authorized assigned work if it is runnable/);
    assert.match(idle, /staying within its scope/);
    assert.match(idle, /Respect human steering and explicit stop, pause, handover, session-end, approval, decision and waiting instructions/);
    assert.match(idle, /done or cancelled.*genuinely waiting or blocked with no runnable assigned work; record rest_note as required/);
    assert.match(idle, /Awareness-only notices need no acknowledgement or reply/);
    assert.doesNotMatch(idle, /then end your turn/);
    const mid = deliveryText([notice], true, 7);
    assert.ok(mid.endsWith('Take them into account now: if they change what you are doing, adjust; if they need an action, do it through the harness tools; then carry on with your work.'));
    const typed = { urgent: 1, body: '[@manu, typing in this session]\nStop and wait for my approval.', type: 'session.input', entity_id: 7 };
    for (const midTurn of [false, true]) {
      assert.equal(deliveryText([typed], midTurn, 7), typed.body);
      assert.equal(deliveryText([typed], midTurn, 8), '');
      assert.equal(deliveryText([notice, typed], midTurn, 7), `${typed.body}\n\n${deliveryText([notice], midTurn, 7)}`);
      assert.equal(deliveryText([notice, notice], midTurn, 7).split(body).length - 1, 2, 'equal notices remain distinct');
    }
    cases++;
  }
}
// Ending a successful notice turn still idles; the wording must not introduce a wake loop.
const session = { prompt: null, error: null, sdk_session_id: null, end_requested: 0 };
assert.equal(afterTurn({}, session).status, 'idle');
assert.equal(afterTurn({}, { ...session, end_requested: 1 }).status, 'done');
assert.equal(afterTurn({ error: 'aborted by host', paused: true }, session).status, 'queued');
assert.ok(LAZY_TYPES.includes('rest.noted') && LAZY_TYPES.includes('staff.paused'));
assert.ok(QUIET_TYPES.includes('ticket.landed'));
assert.equal(deliveryText([], false, 7), '');
console.log(`PASS ${cases} urgent/nonurgent notice scenarios; typed input, duplicate delivery, midturn, idle/end/pause and lazy notice contracts`);
