"""D-32 disconnected service prototype. Synthetic callers/children only.

Consumes T-89 prepared intents, never replaces its admission/ranking algorithm.
Native handles and terminal proof remain private to the service. No RPC listener,
credentials, service installation, ACL change or production host wiring.
"""
from contextlib import contextmanager
from pathlib import Path
import copy
import json
import math
import os
import secrets
import sqlite3
import threading
import time


# In-memory, process-lifetime one-use ownership. Deliberately never recovered from
# SQLite or a sidecar. Trusted disposable setup only, not a production oracle.
_enrollment_lock = threading.Lock()
_enrolled_owners = {}


def validate_state(state):
    """Reject malformed snapshots; never reinterpret booleans/strings as capacity."""
    integer = lambda n: type(n) is int and 0 <= n <= 9007199254740991
    number = lambda n: type(n) in (int, float) and math.isfinite(n)
    text = lambda value: isinstance(value, str) and bool(value)
    if (not isinstance(state, dict) or not {'epoch', 'sequence', 'policy', 'queues', 'reservations'} <= state.keys()
            or set(state) - {'epoch', 'owner', 'sequence', 'lastCompany', 'policy', 'queues', 'reservations'}
            or not integer(state['epoch']) or not integer(state['sequence'])
            or bool(state['epoch']) != bool(state.get('owner'))):
        raise RuntimeError('authority state corrupt')
    policy = state['policy']
    if (not isinstance(policy, dict) or set(policy) != {'globalCap', 'companyCaps', 'identities', 'signIns'}
            or not integer(policy['globalCap']) or not isinstance(policy['companyCaps'], dict)
            or not all(integer(n) for n in policy['companyCaps'].values())
            or not isinstance(policy['identities'], dict) or not all(text(n) for n in policy['identities'].values())
            or not isinstance(policy['signIns'], dict)):
        raise RuntimeError('authority policy corrupt')
    for quota in policy['signIns'].values():
        if (not isinstance(quota, dict) or set(quota) != {'observedAt', 'validUntil', 'holdUntil', 'windows', 'maxConcurrent'}
                or not all(number(quota[key]) for key in ('observedAt', 'validUntil', 'holdUntil'))
                or quota['validUntil'] < quota['observedAt'] or not integer(quota['maxConcurrent'])
                or not isinstance(quota['windows'], list)
                or not all(n is None or number(n) and 0 <= n <= 100 for n in quota['windows'])):
            raise RuntimeError('authority quota corrupt')
    if not isinstance(state['queues'], list) or not isinstance(state['reservations'], list):
        raise RuntimeError('authority queues corrupt')
    seen, ids = set(), set()
    for row in state['queues'] + state['reservations']:
        if not isinstance(row, dict) or not all(text(row.get(key)) for key in ('company', 'request', 'account')):
            raise RuntimeError('authority request corrupt')
        key = (row['company'], row['request'])
        if key in seen:
            raise RuntimeError('duplicate authority request')
        seen.add(key)
    for slot in state['reservations']:
        if (not text(slot.get('id')) or slot['id'] in ids or not text(slot.get('signIn'))
                or slot.get('phase') not in ('reserved', 'starting', 'running', 'released')
                or slot['phase'] in ('starting', 'running') and not text(slot.get('incarnation'))):
            raise RuntimeError('authority reservation corrupt')
        ids.add(slot['id'])


class Service:
    def __init__(self, path, generation, registry_revision, owner, native, clients, clock=None):
        raise RuntimeError('reconstruction denied: authority freshness requires trusted reconciliation')

    @classmethod
    def create_disposable(cls, path, generation, registry_revision, owner, native, clients, initial_state, clock=None):
        """Explicit trusted fixture bootstrap; never opens an existing authority.

        This is not recovery. Reopening/restoring after process death stays barred
        until an independently trusted reconciliation mechanism is qualified.
        Failed initialization burns enrollment and preserves partial files.
        """
        if owner != native.owner:
            raise ValueError('owner must be this native supervisor incarnation')
        with _enrollment_lock:
            if owner in _enrolled_owners:
                raise RuntimeError('native owner enrollment already consumed')
            _enrolled_owners[owner] = native  # retain owner identity even after close/failure
        db, fd = None, None
        try:
            native.assert_owned()
            target = Path(path)
            parent = target.parent.resolve(strict=True)
            canonical = parent / target.name
            if not target.is_absolute() or os.path.normcase(str(target)) != os.path.normcase(str(canonical)):
                raise ValueError('fresh authority path must be absolute and canonical')
            if not generation or not registry_revision:
                raise ValueError('authority metadata required')
            state = copy.deepcopy(initial_state)
            validate_state(state)
            if state.get('owner') != owner:
                raise ValueError('fresh intent owner mismatch')
            # O_EXCL rejects existing files, links and concurrent creators. Do not
            # resolve the final component into an old DB or silently reuse it.
            fd = os.open(target, os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o666)
            stat = os.fstat(fd)
            identity = (stat.st_dev, stat.st_ino)
            db = sqlite3.connect(target.as_uri() + '?mode=rw', uri=True, isolation_level=None)
            db.execute('PRAGMA busy_timeout=5000')
            db.execute('PRAGMA journal_mode=DELETE')
            db.execute('PRAGMA synchronous=FULL')
            db.execute('BEGIN IMMEDIATE')
            db.execute('CREATE TABLE authority(id INTEGER PRIMARY KEY CHECK(id=1), format INTEGER NOT NULL, '
                       'generation TEXT NOT NULL, registry_revision TEXT NOT NULL, state_json TEXT NOT NULL)')
            db.execute('CREATE TABLE supervisor_evidence(reservation TEXT NOT NULL, incarnation TEXT NOT NULL, '
                       'evidence_json TEXT NOT NULL, PRIMARY KEY(reservation,incarnation))')
            db.execute('INSERT INTO authority VALUES(1,1,?,?,?)', (generation, registry_revision, json.dumps(state)))
            native.assert_owned()
            current = target.stat()
            if (current.st_dev, current.st_ino) != identity or target.resolve(strict=True) != canonical:
                raise RuntimeError('authority replaced during initialization')
            db.execute('COMMIT')
            native.assert_owned()
            self = object.__new__(cls)
            self._initialize(target, generation, registry_revision, owner, native, clients, clock, db, identity)
            return self
        except BaseException:
            if db is not None:
                db.close()  # rollback if needed; no file deletion or automatic re-enrollment
            raise
        finally:
            if fd is not None:
                os.close(fd)

    def _initialize(self, path, generation, registry_revision, owner, native, clients, clock, db, identity):
        self.path, self.file_identity = path, identity
        self.generation, self.registry_revision, self.owner = generation, registry_revision, owner
        self.native = native
        self.clients = {token: (principal, frozenset(companies)) for token, (principal, companies) in clients.items()}
        self.clock = clock or (lambda: int(time.time() * 1000))
        self.last_at = None
        self.children = {}
        self._expected_evidence = {}
        self.frozen = False
        self.busy = False
        self._closed = False
        self.db = db

    def _file_id(self):
        stat = self.path.stat()
        return stat.st_dev, stat.st_ino

    def _auth(self, token, company):
        if not isinstance(token, str):
            raise PermissionError('scheduler authentication required')
        found = next((value for known, value in self.clients.items() if secrets.compare_digest(token, known)), None)
        if not found or company not in found[1]:
            raise PermissionError('scheduler company denied')
        return found[0]

    @contextmanager
    def _transaction(self):
        if self.frozen or self.busy:
            raise RuntimeError('service frozen or reentrant')
        self.busy = True
        begun = False
        try:
            self.native.assert_owned()
            if self._file_id() != self.file_identity:
                raise RuntimeError('authority file replaced')
            self.db.execute('BEGIN IMMEDIATE')
            begun = True
            row = self.db.execute('SELECT format,generation,registry_revision,state_json FROM authority WHERE id=1').fetchone()
            if not row or row[:3] != (1, self.generation, self.registry_revision):
                raise RuntimeError('authority metadata mismatch')
            state = json.loads(row[3])
            validate_state(state)
            # Live-session continuity also rejects same-inode rollback/deletion of
            # evidence. This memory is never restored or treated as crash recovery.
            for identity, expected in self._expected_evidence.items():
                slot = next((r for r in state['reservations'] if (r['id'], r.get('incarnation')) == identity), None)
                phase = 'released' if expected['kind'] == 'exited' else 'running' if expected['kind'] == 'running' else 'starting'
                if self._evidence(*identity) != expected or not slot or slot['phase'] != phase:
                    raise RuntimeError('live authority history lost; reconciliation required')
            yield state
            validate_state(state)
            self.native.assert_owned()
            if self._file_id() != self.file_identity:
                raise RuntimeError('authority file replaced during transaction')
            self.db.execute('UPDATE authority SET state_json=? WHERE id=1', (json.dumps(state),))
            self.db.execute('COMMIT')
            begun = False
        except BaseException:
            if begun:
                self.db.execute('ROLLBACK')
            # Exceptions cannot mint capacity; operator reconciles native/store failures.
            self.frozen = True
            raise
        finally:
            self.busy = False

    def _intent(self, state, fence, reservation_id, company, at):
        if fence != {'owner': self.owner, 'epoch': state['epoch']} or state.get('owner') != self.owner:
            raise PermissionError('stale owner fence')
        slot = next((r for r in state['reservations'] if r['id'] == reservation_id), None)
        if not slot or slot['company'] != company or not slot.get('incarnation'):
            raise PermissionError('prepared company intent missing')
        if slot['phase'] not in ('starting', 'running'):
            raise RuntimeError('intent is not occupied')
        policy = state['policy']
        key = json.dumps([company, slot['account']], separators=(',', ':'))
        if policy['identities'].get(key) != slot['signIn']:
            raise RuntimeError('canonical identity mismatch')
        quota = policy['signIns'].get(slot['signIn'])
        if (not quota or not quota['observedAt'] <= at < quota['validUntil'] or at < quota['holdUntil']
                or not quota['windows'] or any(n is None or not 0 <= n < 100 for n in quota['windows'])):
            raise RuntimeError('quota unknown, stale, held or exhausted')
        occupied = [r for r in state['reservations'] if r['phase'] != 'released']
        if (len(occupied) > policy['globalCap']
                or sum(r['company'] == company for r in occupied) > policy['companyCaps'].get(company, 0)
                or sum(r['signIn'] == slot['signIn'] for r in occupied) > quota['maxConcurrent']):
            raise RuntimeError('current cap denies start')
        return slot

    def _time(self):
        at = self.clock()
        if not isinstance(at, (int, float)) or self.last_at is not None and at < self.last_at:
            self.frozen = True
            raise RuntimeError('authority clock rollback')
        self.last_at = at
        return at

    def _evidence(self, reservation, incarnation):
        row = self.db.execute('SELECT evidence_json FROM supervisor_evidence WHERE reservation=? AND incarnation=?',
                              (reservation, incarnation)).fetchone()
        return json.loads(row[0]) if row else None

    def _record(self, reservation, incarnation, evidence):
        self.db.execute('INSERT INTO supervisor_evidence VALUES (?,?,?) ON CONFLICT(reservation,incarnation) '
                        'DO UPDATE SET evidence_json=excluded.evidence_json',
                        (reservation, incarnation, json.dumps(evidence)))
        self._expected_evidence[(reservation, incarnation)] = copy.deepcopy(evidence)

    def start(self, token, company, fence, reservation_id):
        principal = self._auth(token, company)
        at = self._time()
        with self._transaction() as state:
            slot = self._intent(state, fence, reservation_id, company, at)
            identity = (slot['id'], slot['incarnation'])
            prior = self._evidence(*identity)
            if prior:
                # Reconnect to this same service may use retained handles; a restarted
                # service cannot reconstruct them from PID/journal and never respawns.
                return {'status': 'running' if identity in self.children and slot['phase'] == 'running' else 'uncertain'}
            if slot['phase'] != 'starting':
                raise RuntimeError('missing durable start intent')
            # T-89 binds a prepared start to its acquisition epoch. A takeover
            # cannot turn a retained old intent with a missing journal into work.
            if slot['incarnation'] != f"{fence['epoch']}:{slot['id']}":
                raise RuntimeError('retained intent belongs to another start epoch')
            attempt = {'version': 1, 'authorityId': self.generation, 'owner': self.owner, 'epoch': fence['epoch'],
                       'reservation': slot['id'], 'incarnation': slot['incarnation'], 'company': company,
                       'principal': principal, 'at': at, 'kind': 'attempted'}
            self._record(*identity, attempt)
        # Commit BEFORE entering the native call. A crash/error can otherwise
        # roll back all evidence of a possible child. Missing handles after this
        # point retain capacity forever unless trusted terminal proof resolves it.
        with self._transaction() as state:
            slot = self._intent(state, fence, reservation_id, company, self._time())
            if self._evidence(*identity) != attempt:
                raise RuntimeError('durable start attempt changed')
            child = self.native.create_suspended(company, slot['incarnation'])
            self.children[identity] = child
            binding = {'version': 1, 'authorityId': self.generation, 'owner': self.owner, 'epoch': fence['epoch'],
                       'reservation': slot['id'], 'incarnation': slot['incarnation'], 'company': company,
                       'principal': principal, 'native': self.native.binding(child), 'at': at, 'kind': 'bound'}
            self._record(*identity, binding)
        # Binding is durable before resume. Revalidate inside a new write transaction;
        # any changed fence/quota/hold/cap retains a suspended occupied child.
        with self._transaction() as state:
            slot = self._intent(state, fence, reservation_id, company, self._time())
            self.native.resume(child)
            slot['phase'] = 'running'
            binding['kind'] = 'running'
            self._record(*identity, binding)
        return {'status': 'running', 'reservation': reservation_id, 'incarnation': slot['incarnation']}

    def poll(self, token, company, fence, reservation_id):
        self._auth(token, company)
        with self._transaction() as state:
            if fence != {'owner': self.owner, 'epoch': state['epoch']} or state.get('owner') != self.owner:
                raise PermissionError('stale owner fence')
            slot = next((r for r in state['reservations'] if r['id'] == reservation_id and r['company'] == company), None)
            if not slot or not slot.get('incarnation'):
                raise PermissionError('unknown prepared intent')
            identity = (slot['id'], slot['incarnation'])
            evidence = self._evidence(*identity)
            if slot['phase'] == 'released':
                return {'status': 'released'} if evidence and evidence['kind'] == 'exited' else {'status': 'uncertain'}
            child = self.children.get(identity)
            if not child or not evidence:
                return {'status': 'uncertain'}
            if evidence['native'] != self.native.binding(child) or evidence['owner'] != self.owner or evidence['epoch'] != fence['epoch']:
                raise RuntimeError('private native binding mismatch')
            # Native implementation requires exact retained root HANDLE signal and
            # empty private job membership. Caller cannot submit terminal evidence.
            if not self.native.closed_tree(child):
                return {'status': 'running-or-uncertain'}
            evidence['kind'], evidence['at'] = 'exited', self._time()
            slot['phase'] = 'released'
            self._record(*identity, evidence)  # evidence and capacity release commit atomically
            return {'status': 'released'}

    def inspect(self):
        # Trusted fixture diagnostics only; not exposed to untrusted clients.
        return copy.deepcopy(json.loads(self.db.execute('SELECT state_json FROM authority WHERE id=1').fetchone()[0]))

    def close(self):
        # Closing native jobs can terminate children, but never clears reservations.
        # Shutdown must not release machine ownership before cleanup resolves.
        self.frozen = True
        if self._closed:
            return
        try:
            self.native.close()
        finally:
            self.db.close()
        self._closed = True  # failed owned cleanup may be retried, never re-enrolled
