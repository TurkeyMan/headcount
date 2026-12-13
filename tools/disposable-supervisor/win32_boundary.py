"""Disposable ctypes adapter derived from T-98 V-229 APIs; separately unqualified.

Only this artifact's synthetic leaf is allowlisted. No provider/Node launcher.
No installation, credentials, services or machine provisioning.
"""
import ctypes as C
from ctypes import wintypes as W
from dataclasses import dataclass
import os
from pathlib import Path
import subprocess
import sys
import time
import threading
import uuid

K = C.WinDLL('kernel32', use_last_error=True)
H, P, S = W.HANDLE, C.c_void_p, C.c_size_t
OWNED_NAMES = set()
OWNED_LOCK = threading.Lock()


def api(name, result, *args):
    function = getattr(K, name)
    function.restype, function.argtypes = result, args
    return function


close = api('CloseHandle', W.BOOL, H)
wait = api('WaitForSingleObject', W.DWORD, H, W.DWORD)
mutex = api('CreateMutexW', H, P, W.BOOL, W.LPCWSTR)
release_mutex = api('ReleaseMutex', W.BOOL, H)
thread_id = api('GetCurrentThreadId', W.DWORD)
job_create = api('CreateJobObjectW', H, P, W.LPCWSTR)
job_set = api('SetInformationJobObject', W.BOOL, H, C.c_int, P, W.DWORD)
job_query = api('QueryInformationJobObject', W.BOOL, H, C.c_int, P, W.DWORD, P)
job_terminate = api('TerminateJobObject', W.BOOL, H, W.UINT)
in_job = api('IsProcessInJob', W.BOOL, H, H, C.POINTER(W.BOOL))
get_times = api('GetProcessTimes', W.BOOL, H, P, P, P, P)
resume_thread = api('ResumeThread', W.DWORD, H)
init_attr = api('InitializeProcThreadAttributeList', W.BOOL, P, W.DWORD, W.DWORD, C.POINTER(S))
update_attr = api('UpdateProcThreadAttribute', W.BOOL, P, W.DWORD, S, P, S, P, P)
delete_attr = api('DeleteProcThreadAttributeList', None, P)


class SI(C.Structure):
    _fields_ = [('cb', W.DWORD), ('reserved', W.LPWSTR), ('desktop', W.LPWSTR), ('title', W.LPWSTR),
                ('x', W.DWORD), ('y', W.DWORD), ('xs', W.DWORD), ('ys', W.DWORD), ('xc', W.DWORD),
                ('yc', W.DWORD), ('fill', W.DWORD), ('flags', W.DWORD), ('show', W.WORD),
                ('cb2', W.WORD), ('res2', P), ('stdin', H), ('stdout', H), ('stderr', H)]


class SIX(C.Structure):
    _fields_ = [('si', SI), ('attrs', P)]


class PI(C.Structure):
    _fields_ = [('process', H), ('thread', H), ('pid', W.DWORD), ('tid', W.DWORD)]


class BASIC(C.Structure):
    _fields_ = [('perprocess', C.c_int64), ('perjob', C.c_int64), ('flags', W.DWORD), ('min', S),
                ('max', S), ('active', W.DWORD), ('affinity', S), ('priority', W.DWORD), ('scheduling', W.DWORD)]


class EXT(C.Structure):
    _fields_ = [('basic', BASIC), ('io', C.c_uint64 * 6), ('pm', S), ('jm', S), ('ppm', S), ('pjm', S)]


create_process = api('CreateProcessW', W.BOOL, W.LPCWSTR, W.LPWSTR, P, P, W.BOOL, W.DWORD,
                     P, W.LPCWSTR, P, C.POINTER(PI))


def checked(value):
    if not value:
        raise C.WinError(C.get_last_error())
    return value


def new_job():
    handle = checked(job_create(None, None))
    try:
        limits = EXT()
        limits.basic.flags = 0x2000  # KILL_ON_JOB_CLOSE; neither breakaway flag
        checked(job_set(handle, 9, C.byref(limits), C.sizeof(limits)))
        return handle
    except BaseException:
        close(handle)
        raise


def members(handle):
    buffer = C.create_string_buffer(65536)
    checked(job_query(handle, 3, buffer, len(buffer), None))
    assigned, count = (W.DWORD * 2).from_buffer(buffer)
    if assigned != count:
        raise RuntimeError('incomplete job membership snapshot')
    return list((S * count).from_buffer(buffer, 8))


def birth(handle):
    values = [C.c_uint64() for _ in range(4)]
    checked(get_times(handle, *(C.byref(value) for value in values)))
    return values[0].value


@dataclass
class Child:
    process: object
    thread: object
    job: object
    pid: int
    creation: int
    incarnation: str
    output: str


class NativeBoundary:
    def __init__(self, namespace, companies, output, leaf_script):
        if not namespace.startswith('Global\\Harness.T92.Disposable.'):
            raise ValueError('only random disposable namespace is allowed')
        self.companies = {key: str(Path(value).resolve(strict=True)) for key, value in companies.items()}
        self.output, self.leaf_script = Path(output).resolve(strict=True), str(Path(leaf_script).resolve(strict=True))
        self.owner = str(uuid.uuid4())
        self.thread = thread_id()
        self.namespace = namespace
        # Windows mutexes are reentrant on the owning thread. Deny another local
        # authority object as well as independent process contenders.
        with OWNED_LOCK:
            if namespace in OWNED_NAMES:
                raise RuntimeError('machine ownership denied')
            OWNED_NAMES.add(namespace)
        self.lock = None
        self.acquired = False
        self.cleanup = None
        self.children = []
        try:
            self.lock = checked(mutex(None, False, namespace))
            outcome = wait(self.lock, 0)
            if outcome not in (0, 128):
                raise RuntimeError('machine ownership denied')
            self.acquired = True
            self.cleanup = new_job()
        except BaseException:
            if self.acquired:
                release_mutex(self.lock)
            if self.lock:
                close(self.lock)
            with OWNED_LOCK:
                OWNED_NAMES.discard(namespace)
            raise

    def assert_owned(self):
        if not self.acquired or thread_id() != self.thread:
            raise RuntimeError('native ownership/thread lost')

    def create_suspended(self, company, incarnation, *, test_contender=None):
        self.assert_owned()
        home = self.companies[company]
        child_job = new_job()
        pi = PI()
        initialized = False
        attrs = None
        try:
            size = S()
            init_attr(None, 1, 0, C.byref(size))
            attrs = C.create_string_buffer(size.value)
            checked(init_attr(attrs, 1, 0, C.byref(size)))
            initialized = True
            handles = (H * 2)(self.cleanup, child_job)
            checked(update_attr(attrs, 0, 0x2000D, handles, C.sizeof(handles), None, None))
            info = SIX()
            info.si.cb, info.attrs = C.sizeof(info), C.addressof(attrs)
            # Explicit synthetic-only argv and minimal environment; no inherited credentials.
            output = str(self.output / f'{uuid.uuid4()}.json')
            if test_contender is not None and test_contender != self.namespace:
                raise ValueError('fixture contender must use this disposable namespace')
            argv = ([sys.executable, self.leaf_script, '--synthetic-contender', self.namespace, output]
                    if test_contender else [sys.executable, self.leaf_script, '--synthetic-leaf', output])
            command = C.create_unicode_buffer(subprocess.list2cmdline(argv))
            env = {'SystemRoot': os.environ.get('SystemRoot', r'C:\Windows'),
                   'HARNESS_HOME': home, 'HARNESS_COMPANY': company, 'T92_CHILD_INCARNATION': incarnation}
            environment = C.create_unicode_buffer('\0'.join(f'{key}={value}' for key, value in sorted(env.items())) + '\0\0')
            checked(create_process(sys.executable, command, None, None, False, 0x08000000 | 0x80000 | 4 | 0x400,
                                   environment, home, C.byref(info), C.byref(pi)))
            child = Child(pi.process, pi.thread, child_job, pi.pid, 0, incarnation, output)
            self.children.append(child)  # retain before subsequent fallible membership check
            child.creation = birth(pi.process)
            member = W.BOOL()
            checked(in_job(child.process, child.job, C.byref(member)))
            if not member.value:
                raise RuntimeError('creation-time job assignment absent')
            return child
        except BaseException:
            # Any ambiguous native failure retains service capacity. Only owned job cleanup.
            if not pi.process:
                close(child_job)
            raise
        finally:
            if initialized:
                delete_attr(attrs)

    def binding(self, child):
        if not any(known is child for known in self.children) or birth(child.process) != child.creation:
            raise RuntimeError('retained native identity mismatch')
        return {'pid': child.pid, 'creationFiletime': child.creation, 'incarnation': child.incarnation}

    def resume(self, child):
        self.assert_owned()
        self.binding(child)
        if resume_thread(child.thread) == 0xFFFFFFFF:
            raise C.WinError(C.get_last_error())

    def closed_tree(self, child):
        self.assert_owned()
        self.binding(child)
        return wait(child.process, 0) == 0 and not members(child.job)

    def close(self):
        self.assert_owned()
        checked(job_terminate(self.cleanup, 99))
        deadline = time.monotonic() + 5
        for child in self.children:
            if wait(child.process, 5000) != 0:
                raise RuntimeError('owned child cleanup not positively signalled')
        while members(self.cleanup):
            if time.monotonic() >= deadline:
                raise RuntimeError('owned job cleanup not empty')
            time.sleep(.01)
        for child in self.children:
            close(child.thread)
            close(child.process)
            close(child.job)
        close(self.cleanup)
        checked(release_mutex(self.lock))
        close(self.lock)
        with OWNED_LOCK:
            OWNED_NAMES.discard(self.namespace)
        self.acquired = False
