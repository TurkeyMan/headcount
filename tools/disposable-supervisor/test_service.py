"""Pure service/SQLite protocol tests. No native module import or process creation."""
import json
from pathlib import Path
import secrets
import sqlite3
import shutil
import threading
import uuid
import unittest
from unittest.mock import patch

from service_core import Service


def seed_state(owner):
    return {'epoch': 1, 'owner': owner, 'sequence': 1,
             'policy': {'globalCap': 1, 'companyCaps': {'alpha': 1, 'beta': 1},
                        'identities': {'["alpha","1"]': 'shared', '["beta","1"]': 'shared'},
                        'signIns': {'shared': {'observedAt': 0, 'validUntil': 200, 'holdUntil': 0,
                                               'windows': [20], 'maxConcurrent': 1}}},
             'queues': [], 'reservations': [{'company': 'alpha', 'request': 'request-1', 'account': '1',
                                             'id': 'slot-1', 'signIn': 'shared', 'phase': 'starting', 'incarnation': '1:slot-1'}]}


def seed(path, owner, generation='synthetic-generation'):
    state = seed_state(owner)
    with Path(path).open('xb'):
        pass
    db = sqlite3.connect(path)
    db.executescript('CREATE TABLE authority(id INTEGER PRIMARY KEY CHECK(id=1), format INTEGER NOT NULL, '
                     'generation TEXT NOT NULL, registry_revision TEXT NOT NULL, state_json TEXT NOT NULL);'
                     'CREATE TABLE supervisor_evidence(reservation TEXT NOT NULL, incarnation TEXT NOT NULL, '
                     'evidence_json TEXT NOT NULL, PRIMARY KEY(reservation,incarnation));')
    db.execute('INSERT INTO authority VALUES(1,1,?,?,?)', (generation, 'synthetic-v1', json.dumps(state)))
    db.commit()
    db.close()


class FakeNative:
    def __init__(self):
        self.owner = secrets.token_hex(16)
        self.owned = True
        self.created = 0
        self.closed = False
        self.resume_error = False
        self.create_error = False
        self.wrong_identity = False

    def assert_owned(self):
        if not self.owned:
            raise RuntimeError('native ownership lost')

    def create_suspended(self, company, incarnation):
        self.assert_owned()
        self.created += 1
        if self.create_error:
            raise RuntimeError('ambiguous native call')
        return {'company': company, 'incarnation': incarnation, 'pid': self.created, 'creationFiletime': 123456789}

    def binding(self, child):
        value = {key: child[key] for key in ('pid', 'creationFiletime', 'incarnation')}
        if self.wrong_identity:
            value['creationFiletime'] = 0
        return value

    def resume(self, child):
        if self.resume_error:
            raise RuntimeError('ambiguous resume')

    def closed_tree(self, child):
        return self.closed

    def close(self):
        self.owned = False


class ServiceTests(unittest.TestCase):
    def setUp(self):
        # Inherit the session sandbox ACL. Python3.13 Windows mkdtemp(mode700)
        # excludes the sandbox identity from files inside its new directory.
        self.root = Path(__file__).resolve().parents[2].parent / ('.t92-service-' + str(uuid.uuid4()))
        self.root.mkdir(exist_ok=False)
        self.path = self.root / 'authority.sqlite'
        self.native = FakeNative()
        self.token = secrets.token_hex(32)
        self.service = Service.create_disposable(self.path, 'synthetic-generation', 'synthetic-v1', self.native.owner, self.native,
                               {self.token: ('synthetic-scheduler', ['alpha', 'beta'])}, seed_state(self.native.owner), clock=lambda: 100)
        self.fence = {'owner': self.native.owner, 'epoch': 1}

    def tearDown(self):
        self.service.close()

    def start(self):
        return self.service.start(self.token, 'alpha', self.fence, 'slot-1')

    def test_auth_and_company_pin(self):
        with self.assertRaises(PermissionError):
            self.service.start('caller-assertion', 'alpha', self.fence, 'slot-1')
        with self.assertRaises(PermissionError):
            self.service.start(self.token, 'other-company', self.fence, 'slot-1')
        self.assertFalse(self.service.frozen)
        self.assertEqual(self.native.created, 0)
        self.assertEqual(self.start()['status'], 'running')
        self.assertEqual(self.start()['status'], 'running')
        self.assertEqual(self.native.created, 1)

    def test_private_proof_atomic_release_and_replay(self):
        self.start()
        self.assertEqual(self.service.poll(self.token, 'alpha', self.fence, 'slot-1')['status'], 'running-or-uncertain')
        self.native.closed = True
        self.assertEqual(self.service.poll(self.token, 'alpha', self.fence, 'slot-1')['status'], 'released')
        self.assertEqual(self.service.inspect()['reservations'][0]['phase'], 'released')
        evidence = self.service.db.execute('SELECT evidence_json FROM supervisor_evidence').fetchone()[0]
        self.assertEqual(json.loads(evidence)['kind'], 'exited')
        self.assertEqual(self.service.poll(self.token, 'alpha', self.fence, 'slot-1')['status'], 'released')

    def test_failed_proof_commit_keeps_capacity(self):
        self.start()
        self.service.db.executescript("CREATE TRIGGER fail_proof BEFORE UPDATE ON supervisor_evidence "
                                    "WHEN json_extract(NEW.evidence_json,'$.kind')='exited' BEGIN SELECT RAISE(ABORT,'injected proof failure'); END;")
        self.native.closed = True
        with self.assertRaisesRegex(sqlite3.DatabaseError, 'injected'):
            self.service.poll(self.token, 'alpha', self.fence, 'slot-1')
        self.assertEqual(self.service.inspect()['reservations'][0]['phase'], 'running')
        self.assertEqual(json.loads(self.service.db.execute('SELECT evidence_json FROM supervisor_evidence').fetchone()[0])['kind'], 'running')

    def test_uncertain_native_and_resume_never_release(self):
        self.native.resume_error = True
        with self.assertRaisesRegex(RuntimeError, 'resume'):
            self.start()
        self.assertEqual(self.service.inspect()['reservations'][0]['phase'], 'starting')
        self.assertIsNotNone(self.service.db.execute('SELECT evidence_json FROM supervisor_evidence').fetchone())
        self.assertTrue(self.service.frozen)

    def test_ambiguous_creation_retains_intent(self):
        self.native.create_error = True
        with self.assertRaisesRegex(RuntimeError, 'ambiguous'):
            self.start()
        self.assertEqual(self.service.inspect()['reservations'][0]['phase'], 'starting')
        self.assertEqual(json.loads(self.service.db.execute('SELECT evidence_json FROM supervisor_evidence').fetchone()[0])['kind'], 'attempted')

    def test_failed_attempt_commit_never_calls_native(self):
        self.service.db.executescript("CREATE TRIGGER fail_attempt BEFORE INSERT ON supervisor_evidence "
                                    "BEGIN SELECT RAISE(ABORT,'injected attempt failure'); END;")
        with self.assertRaisesRegex(sqlite3.DatabaseError, 'injected attempt'):
            self.start()
        self.assertEqual(self.native.created, 0)
        self.assertEqual(self.service.inspect()['reservations'][0]['phase'], 'starting')
        self.assertTrue(self.service.frozen)

    def test_ambiguous_create_same_owner_reopen_never_recreates(self):
        self.native.create_error = True
        with self.assertRaisesRegex(RuntimeError, 'ambiguous'):
            self.start()
        self.service.db.close()  # retain native owner, simulate service reconstruction
        self.native.create_error = False
        with self.assertRaisesRegex(RuntimeError, 'reconstruction denied'):
            Service(self.path, 'synthetic-generation', 'synthetic-v1', self.native.owner, self.native,
                    {self.token: ('synthetic-scheduler', ['alpha'])}, clock=lambda: 100)
        self.assertEqual(self.native.created, 1)
        with sqlite3.connect(self.path) as db:
            self.assertEqual(json.loads(db.execute('SELECT state_json FROM authority').fetchone()[0])['reservations'][0]['phase'], 'starting')

    def test_ambiguous_create_takeover_never_recreates(self):
        first = self.native
        first.create_error = True
        with self.assertRaisesRegex(RuntimeError, 'ambiguous'):
            self.start()
        self.service.close()
        self.native = FakeNative()
        db = sqlite3.connect(self.path)
        state = json.loads(db.execute('SELECT state_json FROM authority').fetchone()[0])
        state['owner'], state['epoch'] = self.native.owner, 2
        db.execute('UPDATE authority SET state_json=?', (json.dumps(state),))
        db.commit()
        db.close()
        with self.assertRaisesRegex(RuntimeError, 'reconstruction denied'):
            Service(self.path, 'synthetic-generation', 'synthetic-v1', self.native.owner, self.native,
                    {self.token: ('synthetic-scheduler', ['alpha'])}, clock=lambda: 100)
        self.assertEqual((first.created, self.native.created), (1, 0))

    def test_old_epoch_without_journal_never_starts(self):
        state = self.service.inspect()
        state['epoch'] = 2
        self.service.db.execute('UPDATE authority SET state_json=?', (json.dumps(state),))
        self.fence['epoch'] = 2
        with self.assertRaisesRegex(RuntimeError, 'another start epoch'):
            self.start()
        self.assertEqual(self.native.created, 0)

    def test_clock_or_policy_change_between_bind_and_resume(self):
        times = iter([100, 100, 201])
        self.service.clock = lambda: next(times)
        with self.assertRaisesRegex(RuntimeError, 'quota'):
            self.start()
        self.assertEqual(self.service.inspect()['reservations'][0]['phase'], 'starting')
        self.assertEqual(json.loads(self.service.db.execute('SELECT evidence_json FROM supervisor_evidence').fetchone()[0])['kind'], 'bound')

    def test_wrong_native_identity_and_lost_ownership(self):
        self.start()
        self.native.wrong_identity = True
        with self.assertRaisesRegex(RuntimeError, 'binding'):
            self.service.poll(self.token, 'alpha', self.fence, 'slot-1')
        self.assertEqual(self.service.inspect()['reservations'][0]['phase'], 'running')

    def test_store_loss_freezes_start(self):
        self.service.db.close()  # Windows SQLite prevents rename while its handle is open.
        self.path.rename(self.path.with_suffix('.retained'))
        with self.assertRaises(OSError):
            self.start()
        self.assertTrue(self.service.frozen)
        self.assertEqual(self.native.created, 0)

    def test_stale_owner_never_spawns(self):
        self.fence['epoch'] = 2
        with self.assertRaisesRegex(PermissionError, 'fence'):
            self.start()
        self.assertEqual(self.native.created, 0)

    def test_malformed_capacity_and_quota_are_denied(self):
        state = self.service.inspect()
        state['policy']['globalCap'] = True
        self.service.db.execute('UPDATE authority SET state_json=? WHERE id=1', (json.dumps(state),))
        with self.assertRaisesRegex(RuntimeError, 'policy corrupt'):
            self.start()
        self.assertEqual(self.native.created, 0)

    def test_ownership_loss_before_native_call(self):
        self.native.owned = False
        with self.assertRaisesRegex(RuntimeError, 'ownership lost'):
            self.start()
        self.assertEqual(self.native.created, 0)

    def test_clock_rollback_retains_occupancy(self):
        self.start()
        self.service.clock = lambda: 99
        with self.assertRaisesRegex(RuntimeError, 'clock rollback'):
            self.start()
        self.assertEqual(self.service.inspect()['reservations'][0]['phase'], 'running')

    def test_restarted_service_does_not_reconstruct_handles(self):
        self.start()
        # Simulated same-owner reconnect without handles still returns uncertainty.
        # A genuinely new native incarnation additionally fails the owner fence.
        with self.assertRaisesRegex(RuntimeError, 'reconstruction denied'):
            Service(self.path, 'synthetic-generation', 'synthetic-v1', self.native.owner, self.native,
                    {self.token: ('synthetic-scheduler', ['alpha'])}, clock=lambda: 100)
        self.assertEqual(self.native.created, 1)

    def fresh(self, path, native):
        return Service.create_disposable(path, 'synthetic-generation', 'synthetic-v1', native.owner, native,
                                         {self.token: ('synthetic-scheduler', ['alpha'])}, seed_state(native.owner), clock=lambda: 100)

    def test_stale_restore_reconstruction_denies_and_preserves_occupancy(self):
        backup = self.root / 'pre-attempt.sqlite'
        shutil.copyfile(self.path, backup)
        self.start()
        self.service.db.close()  # keep the live native child/owner
        self.path.rename(self.root / 'started.sqlite')
        shutil.copyfile(backup, self.path)
        before = self.path.read_bytes()
        with self.assertRaisesRegex(RuntimeError, 'reconstruction denied'):
            Service(self.path, 'synthetic-generation', 'synthetic-v1', self.native.owner, self.native, {})
        with self.assertRaisesRegex(RuntimeError, 'enrollment already consumed'):
            self.fresh(self.root / 'another-home.sqlite', self.native)
        self.assertEqual(self.native.created, 1)
        self.assertEqual(self.path.read_bytes(), before)
        with sqlite3.connect(self.path) as db:
            state = json.loads(db.execute('SELECT state_json FROM authority').fetchone()[0])
            self.assertEqual(sum(r['phase'] != 'released' for r in state['reservations']), 1)

    def test_live_same_inode_history_rollback_denies(self):
        old = self.service.inspect()
        self.start()
        self.service.db.execute('UPDATE authority SET state_json=?', (json.dumps(old),))
        self.service.db.execute('DELETE FROM supervisor_evidence')
        with self.assertRaisesRegex(RuntimeError, 'history lost'):
            self.start()
        self.assertEqual(self.native.created, 1)
        self.assertTrue(self.service.frozen)

    def test_failed_init_preserves_partial_path_and_burns_owner(self):
        native, path = FakeNative(), self.root / 'partial.sqlite'
        with patch('service_core.sqlite3.connect', side_effect=sqlite3.OperationalError('injected initialization')):
            with self.assertRaisesRegex(sqlite3.OperationalError, 'injected initialization'):
                self.fresh(path, native)
        self.assertTrue(path.exists())
        with self.assertRaisesRegex(RuntimeError, 'enrollment already consumed'):
            self.fresh(self.root / 'retry.sqlite', native)
        self.assertFalse((self.root / 'retry.sqlite').exists())
        self.assertEqual(native.created, 0)

    def test_owner_loss_during_init_burns_enrollment(self):
        native, path = FakeNative(), self.root / 'owner-loss.sqlite'
        calls = 0
        def owned():
            nonlocal calls
            calls += 1
            if calls == 2:
                raise RuntimeError('ownership lost during init')
        native.assert_owned = owned
        with self.assertRaisesRegex(RuntimeError, 'ownership lost during init'):
            self.fresh(path, native)
        self.assertTrue(path.exists())
        with self.assertRaisesRegex(RuntimeError, 'enrollment already consumed'):
            self.fresh(self.root / 'retry-lost.sqlite', native)
        self.assertEqual(native.created, 0)

    def test_close_never_reenrolls_same_live_owner(self):
        self.start()
        self.service.close()
        self.native.owned = True  # even retained/reasserted owner cannot consume twice
        with self.assertRaisesRegex(RuntimeError, 'enrollment already consumed'):
            self.fresh(self.root / 'after-close.sqlite', self.native)
        with self.assertRaisesRegex(RuntimeError, 'frozen'):
            self.start()
        self.assertEqual(self.native.created, 1)

    def test_existing_and_alias_paths_rejected_without_open(self):
        before = self.path.read_bytes()
        native = FakeNative()
        with patch('service_core.sqlite3.connect', side_effect=AssertionError('must not open existing authority')):
            with self.assertRaises(FileExistsError):
                self.fresh(self.path, native)
        self.assertEqual(self.path.read_bytes(), before)
        alias_native = FakeNative()
        alias = self.root / '..' / self.root.name / 'alias.sqlite'
        with self.assertRaisesRegex(ValueError, 'canonical'):
            self.fresh(alias, alias_native)
        self.assertFalse((self.root / 'alias.sqlite').exists())

    def test_failed_close_denies_reuse_and_allows_cleanup_retry(self):
        with patch.object(self.native, 'close', side_effect=RuntimeError('injected cleanup failure')):
            with self.assertRaisesRegex(RuntimeError, 'cleanup failure'):
                self.service.close()
        self.assertTrue(self.service.frozen)
        with self.assertRaisesRegex(RuntimeError, 'enrollment already consumed'):
            self.fresh(self.root / 'after-failed-close.sqlite', self.native)
        self.service.close()
        self.assertFalse(self.native.owned)

    def test_exclusive_creation_race_has_one_winner(self):
        path = self.root / 'race.sqlite'
        barrier, results = threading.Barrier(2), []
        def contender():
            native = FakeNative()
            barrier.wait()
            try:
                service = self.fresh(path, native)
                service.close()  # close on its SQLite owning thread
                results.append('created')
            except FileExistsError:
                results.append('existing')
            except BaseException as error:
                results.append(repr(error))
        threads = [threading.Thread(target=contender) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(5)
        self.assertTrue(all(not thread.is_alive() for thread in threads))
        self.assertEqual(sorted(results), ['created', 'existing'])


if __name__ == '__main__':
    unittest.main(verbosity=2)
