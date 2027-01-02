"""Keeps what a test starts away from the machine's own model sign-ins. Every probe loads it before it starts anything:
    exec(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "apart.py"), encoding="utf-8").read())

Why: a model client, Codex above all, finds the sign-in of the person at the machine unless it is told of another folder BY NAME.
Pointing USERPROFILE, HOME, APPDATA and LOCALAPPDATA at an empty folder is not enough, and taking CODEX_* out of the environment makes it worse.
A test server so started read the usage of the real Codex sign-in. Nothing ran and nothing was spent, but a test has no business there.

1. Every child the probe starts through subprocess:
  - CODEX_HOME and CLAUDE_CONFIG_DIR name folders made new for that one child, unless the probe names folders of its own;
  - USERPROFILE, HOME, APPDATA and LOCALAPPDATA name another such folder, unless the probe gave the child a home;
  - a provider's variable merely inherited from the surroundings (a key, a token, a base address) is not passed on.
  The folders are made by this run, inside a folder made by this run (beside the probes in tmp, or in the folder APART_AT names).
  None is ever used twice, and nothing that lay there before is ever handed to a child. What a probe sets itself is left alone,
  so a probe with a made-up provider still works. The environment a child was given is kept on it as `.apart_env`.

2. A launcher of test servers puts every request through an ApartGate, one for each server. Before any request to any server,
  other than signing in, every server then running must have shown that it holds no model sign-in: asked for the accounts of every
  company it has, it must name an account of every provider, and every account must say "Not signed in" in a reading taken after
  that server's last start. Anything else stops the test: a sign-in found, an account missing, another error than "Not signed in",
  no answer, a reading from before the start or with no time, an account not read (but see apart_signed_out for the companies of
  one server), a running server with no sign-in to ask it with. Once stopped, every later request of any server, from any
  thread, stops too, and the launcher ends with code 3. Only the provider's name and the kind of fault are printed.
  At its end a launcher asks the same once more of every server still running (`again`); nothing shown earlier counts then.
  A server that is asked nothing but to sign in, and is stopped before anything else is asked of any server, is not looked at.
  A server counts as running from just before it is started until its process has ended: one that does not come up in its time
  and has not ended either is ended, and the test stops; a time that names no real moment (a 32nd of December) is no time."""
import threading as _apart_threading
class ApartStopped(SystemExit):
    "The test must not go on: a server may hold a model sign-in, or could not be shown to hold none."

_APART = {"stopped": None, "live": [], "lock": _apart_threading.RLock()}
APART_EXPECT = ("claude", "codex", "gemini")

def apart_stop(why):
    import sys
    if _APART["stopped"] is None:
        _APART["stopped"] = why; print("STOPPED: %s. Nothing more is tried." % why); sys.stdout.flush()
    raise ApartStopped(3)

def apart_when(text):
    """The time a server gives, in milliseconds; None for anything that is not such a time. A text of the right shape that names no
    moment there ever was (a 32nd day, a 30th of February, an hour 24, a second 60) is no time either: nothing is carried over
    into the next day or month, as a lenient reckoning would, to come out later than the server's start."""
    import datetime, re
    m = re.fullmatch(r"(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d{1,9}))?Z", text, re.A) if isinstance(text, str) else None   # the whole text, plain digits
    if not m: return None
    try: at = datetime.datetime(*(int(x) for x in m.groups()[:6]), tzinfo=datetime.timezone.utc)   # refuses a field out of its range
    except (ValueError, OverflowError): return None
    whole = at - datetime.datetime(1970, 1, 1, tzinfo=datetime.timezone.utc)
    return (whole.days * 86400 + whole.seconds) * 1000 + int((m.group(7) or "0").ljust(3, "0")[:3])

def apart_end(child, wait=30):
    """Ends a process a test started and waits for it; True when it has ended. On Windows what it started goes with it: a server
    started through a command file is a child of the interpreter of that file, and would outlive it."""
    import os, subprocess
    if child.poll() is None and os.name == "nt":
        try: subprocess.run(["taskkill", "/PID", str(child.pid), "/T", "/F"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=wait)
        except Exception: pass
    try:
        if child.poll() is None: child.kill()
    except Exception: pass
    try: child.wait(wait)
    except Exception: pass
    return child.poll() is not None

def apart_signed_out(asks, who, since, expect=APART_EXPECT, patience=60, pause=.5):
    """Returns only when the server has looked for a sign-in of every expected provider, after `since` (milliseconds), and found none.
    `asks`: for each company of the server, by its ID ("" where the server has one company and no ID is said), a function giving
    (status, parsed answer) of GET .../accounts. Every account of every company must say "Not signed in", in a reading whose time
    is later than `since`. Stops the test otherwise.

    One exception, which is how the server works. A server with several companies reads a sign-in they share through the first
    of them only, and gives the others a reading only if it succeeded; with nothing signed in, the other companies' accounts on
    that sign-in are never read. Which sign-in an account uses is, within one server, a matter of its provider, its kind, its
    value and whether it is a companion of another account (signInOf in source/headcount/host/signins.d): the rest of the key is
    the server's own environment, which its companies share. So an account not read passes only if an account with the same
    four in ANOTHER company of this server says "Not signed in" in this same look, read after `since`. A like name is nothing."""
    import time
    end = time.time() + patience
    while True:
        why = None; said = {}; unread = []
        for company, ask in asks.items():
            of = " of the company " + company if company else ""
            try: status, answer = ask()
            except Exception as e: why = "its accounts%s could not be asked for (%s)" % (of, type(e).__name__); break
            rows = answer.get("accounts") if isinstance(answer, dict) else None
            if status != 200 or not isinstance(rows, list) or not all(isinstance(r, dict) for r in rows): why = "its accounts%s were not given (answer %s)" % (of, status); break
            usage = [((str(r.get("provider")), str(r.get("kind")), str(r.get("value") or ""), r.get("parent_account") is not None), r.get("usage")) for r in rows]
            signed = sorted({k[0] for k, u in usage if u is not None and not (isinstance(u, dict) and u.get("ok") is False)})
            if signed: apart_stop("%s found a model sign-in%s (%s)" % (who, of, ", ".join(signed)))
            absent = sorted(set(expect) - {k[0] for k, u in usage})
            other = sorted({k[0] for k, u in usage if u is not None and u.get("error") != "Not signed in"})
            timeless = sorted({k[0] for k, u in usage if u is not None and apart_when(u.get("checked_at")) is None})
            old = sorted({k[0] for k, u in usage if u is not None and (apart_when(u.get("checked_at")) or 0) <= since})
            if absent: why = "it has no account of %s%s" % (", ".join(absent), of)
            elif other: why = "it says something other than \"Not signed in\" of %s%s" % (", ".join(other), of)
            elif timeless: why = "it gives no time for its reading of %s%s" % (", ".join(timeless), of)
            elif old: why = "it has not looked for a sign-in of %s%s since it started" % (", ".join(old), of)
            if why: break
            said[company] = {k for k, u in usage if u is not None}; unread += [(k, company, of) for k, u in usage if u is None]
        if why is None:
            left = sorted({k[0] + of for k, company, of in unread if not any(k in keys for c, keys in said.items() if c != company)})
            if left: why = "it has not looked for a sign-in of %s" % ", ".join(left)
            else: return
        if time.time() > end: apart_stop("%s could not be shown to hold no model sign-in: %s" % (who, why))
        time.sleep(pause)

class ApartGate:
    """One for each test server. `fetch(path, token)` asks the server without passing the gate; `own()` gives the manager's sign-in the
    launcher holds for it, if any; `companies()` gives the IDs of the companies the launcher gave the server, where it gave it several.
    The launcher calls `started()` each time it starts the server, `unstarted(child)` when it did not come up in its time,
    `ended(child)` when it has stopped it, and `before(path, token)` before every request. A request other than signing in goes only when every server then running has been
    looked at since its start: all the companies it lists itself, or else those the launcher named, and any company asked of.
    Each look asks everything anew; nothing shown by an earlier look is carried into it."""
    OPEN = ("/api/auth/setup", "/api/auth/login")   # signing in is how the server can be asked at all
    def __init__(self, fetch, who, own=lambda: None, companies=lambda: (), expect=APART_EXPECT, patience=None):
        import os
        self.fetch, self.who, self.own, self.companies, self.expect = fetch, who, own, companies, expect; self.since = None; self.cleared = set(); self.known = set()
        self.patience = float(os.environ.get("APART_PATIENCE", 60)) if patience is None else patience   # how long a server is given to have looked
    def started(self):
        import time
        with _APART["lock"]:
            self.cleared = set(); self.known = set(); self.since = int(time.time() * 1000)   # taken before the server exists: its readings are later
            if self not in _APART["live"]: _APART["live"].append(self)
    def unstarted(self, child):
        """The launcher has given up waiting for the server to come up. If its process has ended, nothing runs to be looked at, and
        the server is forgotten. If it still runs it may come up later with nobody looking: it is ended, and the test stops whether
        or not that worked. It stays counted as running until the launcher's clearing up has made certain of its end (`ended(child)`)."""
        if child.poll() is not None:
            child.wait(); return self.ended()
        gone = apart_end(child)
        apart_stop("%s did not come up in its time and was still running; it %s" % (self.who, "was ended" if gone else "could not be ended"))
    def ended(self, child=None):
        "The server has stopped, or never ran. Given its process, that is made certain first: one still running is ended; one that will not end stops the test, still counted as running."
        if child is not None and not apart_end(child): apart_stop("%s was to be stopped and could not be ended" % self.who)
        with _APART["lock"]:
            self.since = None; self.cleared = set(); self.known = set()
            if self in _APART["live"]: _APART["live"].remove(self)
    def before(self, path, token=None):
        import re
        if _APART["stopped"] is not None: raise ApartStopped(3)
        if path.split("?")[0] in self.OPEN: return
        m = re.match(r"/api/company/([^/]+)/", path)
        with _APART["lock"]:   # one look at a time: a request waits for every look begun before it
            if _APART["stopped"] is not None: raise ApartStopped(3)
            if self.since is None: apart_stop("%s was asked something before the launcher said it had started" % self.who)
            self._look(m.group(1) if m else "", token)
            for other in list(_APART["live"]):
                if other is not self: other._look("", None)
    def again(self):
        "At the end of a test, of a server still running: everything is asked for and judged once more, and nothing shown before counts."
        if _APART["stopped"] is not None: raise ApartStopped(3)
        with _APART["lock"]:
            if self.since is None: apart_stop("%s was to be looked at again, but the launcher never said it had started" % self.who)
            self._look("", None, anew=True)
    def _look(self, asked, token, anew=False):
        import sys
        if asked in self.cleared and not anew: return
        with_ = self.own() or token
        if not with_: apart_stop("%s is running, and there is no sign-in to ask its accounts with" % self.who)
        # Which companies it has: the server's own list where it gives one, else what the launcher gave it.
        try: status, said = self.fetch("/api/companies", with_)
        except Exception: status, said = None, None
        listed = said.get("companies") if status == 200 and isinstance(said, dict) else None
        every = [str(c["id"]) for c in listed] if isinstance(listed, list) and listed and all(isinstance(c, dict) and c.get("id") for c in listed) else list(self.companies())
        self.known |= set(every) | ({asked} if asked else set())
        todo = sorted(self.known) or [""]
        at = lambda c: ("/api/company/" + c if c else "/api") + "/accounts"
        apart_signed_out({c: (lambda c=c: self.fetch(at(c), with_)) for c in todo}, self.who, self.since, self.expect, self.patience)
        self.cleared = set(todo) | {""}
        print("apart: %s holds no model sign-in%s: it looked since it started, and says so." % (self.who, " (%s)" % ", ".join(todo) if any(todo) else "")); sys.stdout.flush()

def _apart():
    import atexit, os, re, shutil, subprocess, tempfile
    if getattr(subprocess.Popen, "apart", False): return
    base = os.path.normpath(os.environ.get("APART_AT") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "tmp"))
    os.makedirs(base, exist_ok=True)
    run = tempfile.mkdtemp(prefix="no-signin-", dir=base)   # this run's own: whatever else lies in `base` is never touched or handed on
    atexit.register(shutil.rmtree, run, True)
    FOLDERS = {"CODEX_HOME": "codex", "CLAUDE_CONFIG_DIR": "claude"}
    HOMES = ("USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA")
    THEIRS = re.compile(r"OPENAI|ANTHROPIC|CLAUDE|CODEX|GEMINI|GOOGLE|AGY|ANTIGRAVITY", re.I)
    def fresh(kind):
        d = tempfile.mkdtemp(prefix=kind + "-", dir=run)   # fails rather than take a folder that exists
        if os.listdir(d): raise RuntimeError("a folder just made for a test's child is not empty")
        return d
    Before = subprocess.Popen
    class Apart(Before):
        apart = True; unguarded = Before; made_in = run
        def __init__(self, *a, **k):
            around = os.environ; given = k.get("env"); env = dict(around if given is None else given)
            for name in list(env):
                if THEIRS.match(name) and name.upper() not in FOLDERS and env[name] == around.get(name): del env[name]
            for name, kind in FOLDERS.items():
                if not env.get(name) or env[name] == around.get(name): env[name] = fresh(kind)
            home = None
            for name in HOMES:
                if env.get(name, around.get(name)) == around.get(name):
                    home = home or fresh("home"); env[name] = home
            k["env"] = env; self.apart_env = env; super().__init__(*a, **k)
    subprocess.Popen = Apart
_apart()
