"""Run native checks ONLY on Morgan's permitted execution surface.

python probe.py --permitted-native-run <new-output-directory-under-cwd>
Synthetic children only. Not an alternate launcher for denied Node fixtures.
"""
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import time
import uuid


def write(path, value):
    Path(path).write_text(json.dumps(value, indent=2), encoding='utf-8')


def until(read, seconds=8):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        value = read()
        if value:
            return value
        time.sleep(.01)
    raise RuntimeError('bounded observation timed out; not terminal proof')


def read_json(path):
    try:
        return json.loads(Path(path).read_text(encoding='utf-8'))
    except (FileNotFoundError, json.JSONDecodeError):
        return None


def run(output):
    from service_core import Service
    from test_service import seed_state
    from win32_boundary import NativeBoundary, members, wait
    root = Path(output).resolve()
    if not root.is_relative_to(Path.cwd().resolve()):
        raise ValueError('output must be inside the disposable extracted artifact')
    root.mkdir(exist_ok=False)
    companies = {id: root / id for id in ('alpha', 'beta')}
    for home in companies.values():
        home.mkdir()
    namespace = 'Global\\Harness.T92.Disposable.' + str(uuid.uuid4())
    native = NativeBoundary(namespace, companies, root, __file__)
    service = None
    checks = []
    try:
        try:
            another = NativeBoundary(namespace, companies, root, __file__)
        except RuntimeError as error:
            assert 'ownership denied' in str(error)
        else:
            another.close()
            raise AssertionError('same-thread authority reacquired')
        checks.append('same-process competing coordinator denied')
        contender = native.create_suspended('alpha', 'synthetic-contender', test_contender=namespace)
        native.resume(contender)
        report = until(lambda: read_json(contender.output))
        assert report == {'denied': True}, report
        until(lambda: wait(contender.process, 0) == 0 and not members(contender.job))
        checks.append('independent native contender denied')

        path = root / 'authority.sqlite'
        token = secrets.token_hex(32)
        service = Service.create_disposable(path, 'synthetic-generation', 'synthetic-v1', native.owner, native,
                          {token: ('synthetic-scheduler', companies)}, seed_state(native.owner), clock=lambda: 100)
        fence = {'owner': native.owner, 'epoch': 1}
        try:
            service.start('unauthenticated', 'alpha', fence, 'slot-1')
        except PermissionError:
            pass
        else:
            raise AssertionError('unauthenticated scheduler accepted')
        assert service.start(token, 'alpha', fence, 'slot-1')['status'] == 'running'
        child = service.children[('slot-1', '1:slot-1')]
        report = until(lambda: read_json(child.output))
        assert report['company'] == 'alpha' and report['home'] == str(companies['alpha'])
        assert report['incarnation'] == '1:slot-1'
        checks.append('authenticated pinned synthetic start and child environment')
        assert service.start(token, 'alpha', fence, 'slot-1')['status'] == 'running'
        assert len(service.children) == 1
        checks.append('duplicate start does not create another process')
        until(lambda: wait(child.process, 0) == 0)
        # Parent exits before its descendant. Root signal alone must retain capacity.
        assert members(child.job), 'descendant must still exist for this observation'
        assert service.poll(token, 'alpha', fence, 'slot-1')['status'] == 'running-or-uncertain'
        assert service.inspect()['reservations'][0]['phase'] == 'running'
        checks.append('root exit with live descendant retains occupied slot')
        write(child.output + '.desc.release', {'release': True})
        until(lambda: native.closed_tree(child))
        assert service.poll(token, 'alpha', fence, 'slot-1')['status'] == 'released'
        assert service.poll(token, 'alpha', fence, 'slot-1')['status'] == 'released'
        row = service.db.execute('SELECT evidence_json FROM supervisor_evidence').fetchone()[0]
        assert json.loads(row)['kind'] == 'exited'
        checks.append('retained root signal plus empty private job journals terminal proof atomically')
        result = {'checks': checks, 'python': sys.version, 'os': repr(sys.getwindowsversion()),
                  'namespace': namespace, 'production_isolation': 'UNQUALIFIED'}
    finally:
        # Every native child was born in this runner-owned cleanup job. No PID/name scan.
        if service:
            service.close()
        else:
            native.close()
    result['owned_cleanup_verified'] = True
    write(root / 'result.json', result)
    print(json.dumps({'status': 'PASS bounded prototype only', 'checks': checks, 'output': str(root)}))


if __name__ == '__main__':
    if len(sys.argv) == 3 and sys.argv[1] == '--permitted-native-run':
        run(sys.argv[2])
    elif len(sys.argv) == 3 and sys.argv[1] == '--synthetic-leaf':
        output = sys.argv[2]
        descendant = subprocess.Popen([sys.executable, str(Path(__file__).resolve()), '--synthetic-descendant', output + '.desc'])
        until(lambda: read_json(output + '.desc'))
        write(output, {'home': os.environ.get('HARNESS_HOME'), 'company': os.environ.get('HARNESS_COMPANY'),
                       'incarnation': os.environ.get('T92_CHILD_INCARNATION'), 'descendant': descendant.pid})
    elif len(sys.argv) == 3 and sys.argv[1] == '--synthetic-descendant':
        write(sys.argv[2], {'synthetic': True})
        until(lambda: read_json(sys.argv[2] + '.release'), seconds=15)
    elif len(sys.argv) == 4 and sys.argv[1] == '--synthetic-contender':
        from win32_boundary import NativeBoundary
        output = Path(sys.argv[3])
        try:
            contender = NativeBoundary(sys.argv[2], {}, output.parent, __file__)
        except RuntimeError as error:
            if 'ownership denied' not in str(error):
                raise
            write(output, {'denied': True})
        else:
            contender.close()
            write(output, {'denied': False})
    else:
        raise SystemExit('Use --permitted-native-run with a new disposable output directory; no native run performed.')
