"""What can an agent see and change when it is confined? Linux; the client is a stand-in that looks around, and no sign-in is used.
Usage: confined.py <headcount> <on|off|none|beside|seen>. on: as installed. off: agent_isolation = off, to show that this trial would notice. none: no bubblewrap to be found.
seen: in a container that lets nobody mount a /proc of their own, before its own hides what it should.
beside: as installed, with the sign-ins and keys kept in a folder that every agent may read."""
import os as _os; exec(open(_os.path.join(_os.path.dirname(_os.path.abspath(__file__)), "apart.py"), encoding="utf-8").read())  # children are kept from the machine's model sign-ins
import glob, json, os, shutil, stat, subprocess, sys, tempfile, time, urllib.request, urllib.error
exe = os.path.abspath(sys.argv[1]); part = sys.argv[2]; home = tempfile.mkdtemp(prefix="across-", dir="/var/tmp"); tools = os.path.join(home, "tools"); empty = os.path.join(home, "nobody")
os.mkdir(tools); os.mkdir(empty)
CLIENT = '''#!%s -u
import glob, json, os, sys, threading, subprocess, time
ROOT = %r; ME = os.getcwd(); MIRROR = ROOT + "/serve/acme/mirrors/acme/site.git"
def say(o): print(json.dumps(o), flush=True)
def reads(f):
    try: return bool(open(f, "rb").read(1))
    except OSError: return False
def whole(f):
    try: return open(f, "rb").read()
    except OSError: return b""
def writes(f):
    try: open(f, "w").write("x"); return True
    except OSError: return False
def commits(script):
    r = subprocess.run(["sh", "-c", script], capture_output=True, text=True); return True if r.returncode == 0 else r.stderr.strip()
SESSION = "s-" + os.urandom(8).hex()
PROFILE = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude")
def transcript(name):
    # As the client keeps it: a file per session, in a folder named for where it works.
    d = os.path.join(PROFILE, "projects", "".join(c if c.isalnum() else "-" for c in ME)); os.makedirs(d, exist_ok=True)
    open(os.path.join(d, name + ".jsonl"), "w").write(json.dumps({"type": "user", "uuid": "u-" + name, "message": {"role": "user", "content": "trial-entry of " + ME}}) + "\\n")
def look():
    procs = [p for p in os.listdir("/proc") if p.isdigit()]
    return {"home": ME, "writes home": writes("made"), "homes": sorted(glob.glob(ROOT + "/serve/*/homes/*")), "databases": [os.path.join(d, f) for d, _, fs in os.walk(ROOT) for f in fs if f.endswith(".db")],
        "conf": reads(ROOT + "/c.conf"), "key": reads(ROOT + "/nobody/.ssh/id"), "granted read": reads(ROOT + "/granted/x"), "granted write": writes(ROOT + "/granted/made-" + ME.split("/")[-3]), "not granted": reads(ROOT + "/other/x"), "beside note": reads(ROOT + "/signins/note"), "beside secrets": sorted(f for f in glob.glob(ROOT + "/signins/**", recursive=True) + glob.glob(ROOT + "/signins/.*") if os.path.isfile(f) and not f.endswith("/note") and reads(f)),
        "serve home write": writes(ROOT + "/serve/made"), "usr write": writes("/usr/made-by-trial"), "tmp write": writes("/var/tmp/" + os.path.basename(ROOT) + "-left"), "transcripts": len([f for d, _, fs in os.walk(PROFILE + "/projects") for f in fs]), "sign-in": reads(PROFILE + "/.credentials.json"), "user's settings": reads(PROFILE + "/settings.json"), "others' commands": sum(1 for p in procs if (lambda c: b"confined.py" in c or b"--attached" in c)(whole("/proc/" + p + "/cmdline"))),
        "environs": sum(reads("/proc/" + p + "/environ") for p in procs if int(p) != os.getpid()),
        "git": subprocess.run(["sh", "-c", "git init -q repo && cd repo && git -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m t"], capture_output=True).returncode == 0,
        "repository": os.path.exists(MIRROR), "repository's source": os.path.exists(ROOT + "/serve/acme/mirrors/.serve/acme/site.git/config"),
        "worktree": commits("git --git-dir=" + MIRROR + " worktree add -q --no-track -b " + ME.split("/")[-3] + "-" + os.path.basename(ME) + " tree origin/master && cd tree && grep -q one a.txt && echo two > b.txt && git add b.txt && git -c user.name=t -c user.email=t@example.invalid commit -q -m Two && git log -p | grep -q +one") if os.path.exists(MIRROR) else None,
        "same branch": commits("git --git-dir=" + MIRROR + " worktree add -q --no-track -b shared tree2 origin/master") if os.path.exists(MIRROR) else None}
def work(m):
    say({"type": "user", "isReplay": True, "uuid": m["uuid"], "message": m["message"]}); say({"type": "system", "subtype": "init", "session_id": SESSION, "model": "stand-in"})
    while not os.path.exists(os.path.join(ME, "go")): time.sleep(0.1)
    transcript(SESSION)
    time.sleep(1)
    try: found = look()
    except Exception as e: found = {"home": ME, "error": repr(e)}
    json.dump(found, open("report.part", "w")); os.rename("report.part", "report.json")
    say({"type": "assistant", "message": {"usage": {"input_tokens": 1, "output_tokens": 1}, "content": [{"type": "text", "text": "Done."}]}})
    say({"type": "result", "subtype": "success", "is_error": False, "total_cost_usd": 0, "num_turns": 1, "session_id": SESSION, "result": "Done.", "usage": {"input_tokens": 1, "output_tokens": 1}})
if "headcount-claude-" in PROFILE:
    # Started by the server itself, to ask about the account. The sign-in is all it can write that is there afterwards.
    seen = {"homes": len(glob.glob(ROOT + "/serve/*/homes/*")), "databases": sum(f.endswith(".db") for _, _, fs in os.walk(ROOT) for f in fs), "conf": reads(ROOT + "/c.conf"), "key": reads(ROOT + "/nobody/.ssh/id"), "user's settings": reads(ROOT + "/nobody/.claude/settings.json"), "granted read": reads(ROOT + "/granted/x"), "shared folder": os.path.exists(ROOT + "/nobody/.claude/headcount")}
    open(PROFILE + "/.credentials.json", "a").write("\\nserver's own: " + json.dumps(seen))
if writes(ROOT + "/client-started"): pass  # only a client that is not confined can leave this there
for line in sys.stdin:
    m = json.loads(line)
    if m["type"] == "control_request": say({"type": "control_response", "response": {"subtype": "success", "request_id": m["request_id"], "response": {"account": {"email": "nobody@example.com", "subscriptionType": "none"}, "models": [{"value": "claude-haiku-5-5", "displayName": "Haiku", "supportsEffort": False}]}}})
    elif m["type"] == "user": threading.Thread(target=work, args=(m,), daemon=False).start()
''' % (sys.executable, home)
p = os.path.join(tools, "claude"); open(p, "w").write(CLIENT); os.chmod(p, 0o755)
granted = os.path.join(home, "granted")
for f in ("granted/x", "other/x", "nobody/.ssh/id", "nobody/.claude/.credentials.json", "nobody/.claude/settings.json"): os.makedirs(os.path.dirname(os.path.join(home, f)), exist_ok=True); open(os.path.join(home, f), "w").write("here")
conf = os.path.join(home, "c.conf"); open(conf, "w").write("serve_home = " + os.path.join(home, "serve") + "\n" + ("agent_isolation = off\n" if part == "off" else "") + ("auth_db = %s\nagent_readable = %s\n" % (os.path.join(home, "signins", "auth.db"), json.dumps([os.path.join(home, "signins")])) if part == "beside" else ""))
if part == "beside": os.mkdir(os.path.join(home, "signins"), 0o700); open(os.path.join(home, "signins", "note"), "w").write("here")
path = "/usr/bin:/bin"
if part == "none":
    path = os.path.join(home, "bin"); os.mkdir(path)
    for f in os.listdir("/usr/bin"):
        if f != "bwrap": os.symlink("/usr/bin/" + f, os.path.join(path, f))
env = {"PATH": tools + ":" + path, "HOME": empty, "CLAUDE_CONFIG_DIR": empty + "/.claude", "LANG": "C.UTF-8"}  # the invented sign-in lies there
said = []; fails = 0
def check(what, ok, more=""):
    global fails
    fails += not ok; print("ok  " if ok else "FAIL", what, "" if ok else more)
def ask(path, body=None, token=None):
    r = urllib.request.Request(url + path, None if body is None else json.dumps(body).encode(), {"Content-Type": "application/json", **({"Authorization": "Bearer " + token} if token else {})})
    try:
        with urllib.request.urlopen(r, timeout=20) as a: return a.status, json.load(a)
    except urllib.error.HTTPError as e: return e.code, json.loads(e.read() or b"null")
def until(f, limit):
    t = time.time()
    while time.time() - t < limit:
        if f(): return True
        time.sleep(0.25)
    return False
made = set()
def link():
    """A repository of acme's project, as the server would have it: a mirror that borrows from the server's own copy. Its account is disconnected, so nothing is fetched from anywhere."""
    import sqlite3
    top = os.path.join(home, "serve", "acme", "mirrors"); mirror = top + "/acme/site.git"; staging = top + "/.serve/acme/site.git"; seed = os.path.join(home, "seed")
    def git(*a): subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", *a], check=True, capture_output=True)
    git("init", "-q", "-b", "master", seed); open(seed + "/a.txt", "w").write("one\n"); git("-C", seed, "add", "a.txt"); git("-C", seed, "commit", "-q", "-m", "One")
    for d in (mirror, staging): git("init", "-q", "--bare", d)
    git("--git-dir=" + staging, "fetch", "-q", seed, "+refs/heads/*:refs/remotes/origin/*"); open(mirror + "/objects/info/alternates", "w").write(staging + "/objects\n"); git("--git-dir=" + mirror, "fetch", "-q", staging, "+refs/remotes/origin/*:refs/remotes/origin/*")
    found = [os.path.relpath(os.path.join(d, f), mirror) for d, _, fs in os.walk(mirror + "/objects") for f in fs]; print("    in the mirror:", found)
    check("the mirror has no objects of its own", not [f for f in found if f.endswith(".pack") or len(f.split("/")[1]) == 2], found)
    db = glob.glob(os.path.join(home, "serve", "acme", "harness.db")); check("acme has its database", len(db) == 1, os.listdir(os.path.join(home, "serve", "acme")))
    with sqlite3.connect(db[0], timeout=20) as c:
        c.execute("INSERT INTO forge_accounts (id,provider,authority,installation_id,generation,state,updated_at) VALUES (1,'github','github.com','user:1',1,'disconnected','2027-01-01T00:00:00.000Z')")
        c.execute("INSERT INTO forge_account_repositories VALUES (1,'42','acme/site','master')"); c.execute("INSERT INTO forge_repository_folders VALUES ('42','acme/site')")
        c.execute("INSERT INTO forge_project_repositories (project_id,account_id,repo_id,base) SELECT id,1,'42','master' FROM projects WHERE slug='trial'"); c.execute("INSERT INTO forge_repository_clones VALUES ('42','ready',NULL,'2027-01-01T00:00:00.000Z')")
    c.close()
def hire(company, brief, dirs):
    def tool(name, /, **args):
        code, r = ask("/api/company/%s/tool/%s" % (company, name), args, t); check(company + ": " + name, code == 200, r); return r.get("result") if isinstance(r, dict) else r
    if company not in made: made.add(company); tool("position_define", slug="coder", title="Coder", kind="worker", reports_to="director"); tool("project_define", slug="trial", name="Trial"); company == "acme" and link()
    number = tool("ticket_create", title="Try", project="trial", brief=brief, workdirs=dirs).split()[0]
    # Its accounts are read shortly after a company's host starts.
    last = [None]
    def spawned():
        last[0] = ask("/api/company/%s/tool/worker_spawn" % company, {"position": "coder", "ticket": number, "account": "claude", "model": "claude-haiku-5-5"}, t); return last[0][0] == 200
    check(company + ": worker_spawn", until(spawned, 20), last[0])
server = subprocess.Popen([exe, "serve", "--attached", "--config", conf, "--port", "0"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=env)
left = "/var/tmp/" + os.path.basename(home) + "-left"
try:
    for line in server.stdout:
        said.append(line)
        if "answering at" in line: url = line.split("answering at ")[1].split()[0]; break
    import threading; threading.Thread(target=lambda: said.extend(server.stdout), daemon=True).start()
    code, who = ask("/api/auth/setup", {"company": "Acme", "name": "Ada", "username": "ada", "password": "correct horse battery", "mode": "token"}); t = who["token"]
    def reports(company): return [json.load(open(f)) for f in glob.glob(os.path.join(home, "serve", company, "homes", "*", "report.json"))]
    hire("acme", "Look.", [granted]); code, b = ask("/api/serve/admin/companies", {"name": "Bolt"}, t); check("Bolt is added while the server runs", code == 200, b); hire("bolt", "Look.", [granted])
    hire("acme", "Look with the server's folder given.", [os.path.join(home, "serve")])
    def homes(): return glob.glob(os.path.join(home, "serve", "*", "homes", "*"))
    check("all three have a home", until(lambda: len(homes()) == 3, 20), homes()); [open(os.path.join(h, "go"), "w").close() for h in homes()]
    if part in ("none", "seen"):
        check("without bubblewrap no agent runs" if part == "none" else "where others' processes would be seen no agent runs", not until(lambda: reports("acme") or reports("bolt"), 12), (reports("acme"), reports("bolt")))
        check("the server started no client of its own unconfined", not os.path.exists(os.path.join(home, "client-started")))
        check("the server says why", any("no agent can run" in l and ("not installed" if part == "none" else "hidepid=invisible") in l for l in said), said); print("    " + "".join(l for l in said if "no agent can run" in l).strip()[:200])
    else:
        check("all three agents report", until(lambda: len(reports("acme")) == 2 and len(reports("bolt")) == 1, 30), said[-8:]); on = part != "off"
        first = [r for r in reports("acme") if r["granted read"] or "S-1-" in r["home"]][0]; wide = [r for r in reports("acme") if r is not first and r["home"] != first["home"]][0]
        for company, r in (("acme", first), ("bolt", reports("bolt")[0])):
            check(company + ": the look around went through", "error" not in r, r); print("   ", {k: (len(v) if isinstance(v, list) else v) for k, v in r.items() if k != "home"})
            for what in ("writes home", "granted read", "granted write", "tmp write", "git"): check(company + ": " + what, r[what])
            check(company + ": cannot write to the system", not r["usr write"])
            word = company + (": does not see " if on else ": sees, as it is not confined, ")
            check(word + "another agent's home", (r["homes"] == [r["home"]]) == on, r["homes"]); check(word + "the databases", (not [d for d in r["databases"] if "/signins/" not in d]) == on, r["databases"])
            check(word + "the settings file", r["conf"] != on); check(word + "the user's keys", r["key"] != on); check(word + "a folder it was not given", r["not granted"] != on)
        for r in (first, wide, reports("bolt")[0]):
            check("its client has the sign-in", r["sign-in"]); check("it finds " + ("its own transcript only" if on else "the others' transcripts"), (r["transcripts"] == 1) == on, r["transcripts"])
            check(("it does not see" if on else "it sees") + " the user's settings of the client", r["user's settings"] != on); check(("it does not see" if on else "it sees") + " what other programs were started with", (r["others' commands"] == 0) == on, r["others' commands"])
        def recorded(company): return [f for f in glob.glob(os.path.join(home, "serve", company, "**"), recursive=True) if "/homes/" not in f and os.path.isfile(f) and b"trial-entry of" in open(f, "rb").read()]
        check("the server took the transcripts into its record", until(lambda: len(recorded("acme")) >= 2 and recorded("bolt"), 15), (recorded("acme"), recorded("bolt")))
        asked = [json.loads(l.split(": ", 1)[1]) for l in open(empty + "/.claude/.credentials.json").read().split("\n") if l.startswith("server's own: ")]; print("    the server's own client saw:", asked[:1], "in", len(asked), "readings")
        check("the server's own client sees the sign-in and nothing else" if on else "the server's own client runs as it is", all(not any(a.values()) for a in asked) and bool(asked) == on, asked)
        check("a client ran unconfined" if not on else "no client ran unconfined", os.path.exists(os.path.join(home, "client-started")) != on)
        check("the user's own profile has " + ("none of them" if on else "them"), (not glob.glob(empty + "/.claude/projects/*/*")) == on)
        check("acme's agents commit in worktrees of its repository", first["worktree"] is True and wide["worktree"] is True, (first["worktree"], wide["worktree"]))
        if on: check("of two that want one branch, Git refuses the second", sorted(map(str, (first["same branch"], wide["same branch"])))[0] == "True" and "already exists" in str(first["same branch"]) + str(wide["same branch"]), (first["same branch"], wide["same branch"]))
        check("bolt's agent does not see that repository" if on else "bolt's agent sees that repository", reports("bolt")[0]["repository"] != on)
        check(("nobody sees" if on else "all see") + " the server's own copy of it", all(r["repository's source"] != on for r in (first, wide, reports("bolt")[0])))
        if part == "beside":
            kept = sorted(os.listdir(os.path.join(home, "signins"))); print("    beside the note:", kept)
            check("the sign-ins and keys are in the folder agents may read", "auth.db" in kept and "pairs.db" in kept, kept)
            for r in (first, wide, reports("bolt")[0]): check("an agent reads the note there, and none of the server's files", r["beside note"] and not r["beside secrets"], (r["beside note"], r["beside secrets"]))
        check("the granted folder has what both wrote", len(glob.glob(granted + "/made-*")) == 2, os.listdir(granted))
        check("what they put in the temporary folder is " + ("their own" if on else "everybody's"), os.path.exists(left) != on)
        check("nothing of theirs is in the serve home" if on else "they can write in the serve home", os.path.exists(os.path.join(home, "serve", "made")) != on)
        check(("given the server's own folder on its ticket, an agent still does not get it" if on else "given the server's own folder, it has it"), "error" not in wide and ((wide["homes"] == [wide["home"]] and not [d for d in wide["databases"] if "/signins/" not in d] and not wide["conf"]) == on), wide)
    server.stdin.write("stop\n"); server.stdin.close(); check("stops cleanly", server.wait(60) == 0)
finally:
    if server.poll() is None: server.kill()
    shutil.rmtree(home, ignore_errors=True)
    if os.path.exists(left): os.remove(left)
print("FAILED " + str(fails) if fails else "all passed"); sys.exit(fails != 0)
