#!/usr/bin/env python3
"""Install the Linux archive in dist/ under systemd as docs/install-linux.md says, and take it through updates.

For a computer that is thrown away afterwards: it makes a user and a service, and needs to be root. What stands in for
newer versions is the same program behind a script that says another version and, where it is to fail, does so.
"""
import glob, hashlib, http.server, json, os, shutil, sqlite3, ssl, subprocess, sys, tempfile, threading, time, urllib.error, urllib.request

PLACE, HOME, URL = "/opt/headcount", "/home/headcount/companies", "http://127.0.0.1:4781"
DATA, PAIRS = HOME + "/acme/harness.db", HOME + "/pairs.db"
began, token = time.time(), None


def say(*what):
    print(f"{time.time() - began:6.1f}", *what, flush=True)


def run(*command):
    done = subprocess.run(command, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    if done.returncode:
        sys.exit(f"{command} ended with {done.returncode}:\n{done.stdout}")
    return done.stdout.strip()


def journal():
    return run("journalctl", "-u", "headcount", "-o", "cat", "--no-pager")


def check(true, what):
    say("ok " if true else "NOT", what)
    if not true:
        sys.exit("--- the journal\n" + journal())


def until(ready, what, seconds=60):
    end = time.time() + seconds
    while not ready() and time.time() < end:
        time.sleep(0.2)
    check(ready(), what)


def ask(path, body=None, url=URL, by=None):
    by = by or (token if url == URL else None)
    headers = {"Content-Type": "application/json"} | ({"Authorization": "Bearer " + by} if by else {})
    try:
        return json.load(urllib.request.urlopen(urllib.request.Request(url + path, body and json.dumps(body).encode(), headers), timeout=10))
    except (OSError, ValueError):
        return None


def serves():
    """Whether the server answers the person who was signed in at the start, from the company made then."""
    return ask("/api/auth/me") is not None and "Acme" in json.dumps(ask("/api/companies"))


def far(path, body=None):
    """Ask the other server, as the owner of the company there."""
    return ask(path, body, FAR, owner)


def state():
    """The access of each side: by which request, and how it stands. None when a side does not say."""
    return [told and [(one["request"], one["state"]) for one in told["access"]] for told in (ask("/api/access"), far("/api/access"))]


def chats(number, words):
    """Whether what was written in a chat between the companies is there on both sides."""
    asked = {"conversation": f"C-{number}", "limit": 50}
    return all(said and [m["body"] for m in said["result"]["messages"]] == words for said in (ask("/api/tool/conv_read", asked), far("/api/tool/conv_read", asked)))


def said(line):
    return journal().count("[service] " + line)


def update(version, serve=None):
    """Put a version in place whose server does `serve`, a piece of shell, instead of serving."""
    with tempfile.TemporaryDirectory() as folder:
        shutil.copytree("fresh/headcount", folder + "/headcount", copy_function=shutil.copy2)
        os.rename(folder + "/headcount/headcount", folder + "/headcount/server")
        with open(folder + "/headcount/headcount", "w") as script:
            script.write(f"""#!/bin/bash
here="$(dirname "$0")"
if [ "$1" = version ]; then "$here/server" version | sed 's/^headcount .*/headcount {version}/'; exit; fi
if [ "$1" = serve ]; then :; {serve or ""}
fi
exec "$here/server" "$@"
""")
        os.chmod(folder + "/headcount/headcount", 0o755)
        archive = f"/tmp/headcount-{version}.tar.gz"
        run("tar", "-C", folder, "-czf", archive, "headcount")
    with open(archive, "rb") as file:
        sha256 = hashlib.sha256(file.read()).hexdigest()
    say(run("sudo", "-u", "headcount", PLACE + "/headcount", "update", archive, "--sha256", sha256))
    run("systemctl", "restart", "headcount")


def rows(statement):
    with sqlite3.connect(DATA) as db:
        return db.execute(statement).fetchall()


class Door(http.server.BaseHTTPRequestHandler):
    """What stands before the other server as a reverse proxy does: it speaks TLS, and passes on what it is asked."""

    def do_POST(self):
        if self.headers["Host"] != "far.test:4783":
            return self.send_error(421)
        body = self.rfile.read(int(self.headers["Content-Length"]))
        headers = {name: value for name, value in self.headers.items() if name.lower() not in ("connection", "accept-encoding", "content-length")}
        try:
            with urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:4782" + self.path, body, headers), timeout=10) as answer:
                status, said, proof = answer.status, answer.read(), answer.headers.get("X-Headcount-Proof")
        except OSError:
            status, said, proof = 502, b"", None
        self.send_response(status)
        if proof:
            self.send_header("X-Headcount-Proof", proof)
        self.send_header("Content-Length", str(len(said)))
        self.end_headers()
        self.wfile.write(said)

    def log_message(self, *what):
        pass


def elsewhere(public=None):
    """Start the other server, reached by its people on this machine and, once it has a public address, by other servers there."""
    return subprocess.Popen([os.path.abspath("fresh/headcount/headcount"), "serve", "--attached", "--port", "4782"], cwd=AWAY,
        env=os.environ | {"HARNESS_SERVE_HOME": AWAY + "/home"} | ({"HARNESS_PUBLIC_ORIGIN": public} if public else {}), stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def service():
    return run("systemctl", "show", "headcount", "-p", "MainPID", "--value")


os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
archive, = glob.glob("dist/headcount-*-linux-x64.tar.gz")
shutil.rmtree("fresh", ignore_errors=True)
os.mkdir("fresh")
run("tar", "-C", "fresh", "-xzf", archive)

# The other server has a name of its own, and a certificate that this computer trusts. Servers connect to public addresses
# only, so it gets one. That address is nobody's in particular, and here it leads no further than this computer.
FAR, PUBLIC, AWAY = "http://127.0.0.1:4782", "https://far.test:4783", tempfile.mkdtemp()
run("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=far.test", "-addext", "subjectAltName=DNS:far.test",
    "-keyout", AWAY + "/key.pem", "-out", "/usr/local/share/ca-certificates/far-test.crt")
run("update-ca-certificates")
with open("/etc/hosts", "a") as hosts:
    hosts.write("\n192.31.196.1 far.test\n")
run("ip", "address", "add", "192.31.196.1/32", "dev", "lo")
door = http.server.ThreadingHTTPServer(("192.31.196.1", 4783), Door)
tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
tls.load_cert_chain("/usr/local/share/ca-certificates/far-test.crt", AWAY + "/key.pem")
door.socket = tls.wrap_socket(door.socket, server_side=True)
threading.Thread(target=door.serve_forever, daemon=True).start()

# Installed as the instructions say.
run("useradd", "--create-home", "--shell", "/bin/bash", "headcount")
run("tar", "xzf", archive, "-C", "/opt")
with open(PLACE + "/headcount.conf", "w") as conf:
    conf.write(f"serve_home = {HOME}\nport = 4781\n")
run("chown", "-R", "headcount:headcount", PLACE)
shutil.copy(PLACE + "/headcount.service", "/etc/systemd/system/")
run("systemctl", "daemon-reload")
run("systemctl", "enable", "--now", "headcount")
launcher = run("sha256sum", PLACE + "/headcount")
until(lambda: ask("/api/auth/status"), "it answers")
token = ask("/api/auth/setup", {"company": "Acme", "name": "Ada", "username": "ada", "password": "correct horse battery", "mode": "token"})["token"]
check(serves(), "a company is made and its owner signed in")

# This company asks one on another server for access, which is granted there, and their owners chat. Only the other server can be reached, so this one connects.
other = elsewhere()
until(lambda: ask("/api/auth/status", url=FAR), "another server answers")
owner = ask("/api/auth/setup", {"company": "Bell", "name": "Bob", "username": "bob", "password": "correct horse battery", "mode": "token"}, FAR)["token"]
other.stdin.close()
other.wait(60)
other = elsewhere(PUBLIC)
until(lambda: far("/api/access"), "started again, it has an address that others reach")
theirs = far("/api/access")
asked = ask("/api/access/ask", {"to": {"server": theirs["server"], "company": theirs["company"]}, "permissions": {"ours": ["chat"], "theirs": ["chat"]}, "name": "bell"})["access"]
request = asked["request"]
far("/api/access/deliver", {"record": ask("/api/access/" + request)["record"]})
here, there = ask("/api/access/" + request), far("/api/access/" + request)
check(there["self"]["address"] == PUBLIC and here["self"]["address"] is None, "only the other server has an address")
ask("/api/access/check", {"request": request, "terms": asked["terms"], "record": there["record"], "address": PUBLIC})
lies = far("/api/access/check", {"request": request, "terms": far("/api/access")["access"][0]["terms"], "record": here["record"], "address": ""})["access"]
check(state() == [[(request, "asked")]] * 2, "asked for and checked, nothing is granted yet")
far("/api/access/grant", {"request": request, "terms": lies["terms"], "name": "acme"})
paired = [[(request, "active")]] * 2
until(lambda: state() == paired, "granted there, it is in use on both sides")
far("/api/tool/conv_open", {"members": ["@acme:ada"], "title": "Across", "message": "One"})
until(lambda: chats(1, ["One"]), "their owners chat")

# An update that works is accepted. The service is killed as that happens, and systemd starts it from the installed unit.
update("0.2.0")
until(lambda: said("version 0.2.0 is accepted"), "0.2.0 is accepted", 120)
first = service()
run("kill", "-9", first)
until(lambda: service() not in ("0", first) and serves(), "killed, the service is started again and serves")
check(journal().rstrip().count("starting version 0.2.0") == 2 and said("the databases are copied to ") == 1, "it runs 0.2.0, and the databases were copied for the update")

# One that changes the data and ends as if all were well is given up. The version before it serves, and nothing is lost.
update("0.3.0", f"""python3 -c "import sqlite3; db = sqlite3.connect('{DATA}'); db.execute('CREATE TABLE IF NOT EXISTS later(x)'); db.execute('INSERT INTO later VALUES (1)'); db.commit()"; exit 0""")
until(lambda: said("gave up version 0.3.0: back to version 0.2.0") and serves(), "0.3.0 is given up, and 0.2.0 serves")
check(rows("SELECT count(*) FROM later") == [(3,)] and not said("the databases are again"), "what 0.3.0 wrote is still there")

# One that ruins the data and the keys of that access: the version before it cannot run on that, and the copies are put back. A folder is in the way at
# first. No server runs until that is done, also when the service is started again.
os.mkdir(DATA + ".new")
update("0.4.0", f"""echo ruined >'{DATA}'; echo ruined >'{PAIRS}'; exit 1""")
until(lambda: said("gave up version 0.4.0: back to version 0.2.0"), "0.4.0 is given up")
down = "the databases could not be put back from "
until(lambda: said(down), "the databases cannot be put back yet")
starts = said("starting version 0.2.0")
run("systemctl", "restart", "headcount")
tries = said(down)
until(lambda: said(down) > tries, "started again, the service tries that again")
check(said("starting version 0.2.0") == starts, "and starts no server before it is done")
os.rmdir(DATA + ".new")
until(lambda: said("the databases are again as they were before the update") == 1 and serves(), "the databases are put back, and 0.2.0 serves")
check(rows("SELECT count(*) FROM later") == [(3,)], "they hold what they did when 0.4.0 came")
kept = [name for data in (DATA, PAIRS) for name in glob.glob(data + ".replaced-*") if not name.endswith(("-wal", "-shm"))]
check(len(kept) == 2 and all(open(name).read() == "ruined\n" for name in kept), "what was ruined is kept beside them")
until(lambda: state() == paired, "the access is what was granted before, and in use")
far("/api/tool/conv_post", {"conversation": "C-1", "message": "Two"})
until(lambda: chats(1, ["One", "Two"]), "the other server's messages arrive with the key it has")
ask("/api/tool/conv_post", {"conversation": "C-1", "message": "Three"})
until(lambda: chats(1, ["One", "Two", "Three"]), "and it is answered")
other.stdin.close()
other.wait(60)
modes = {name: os.stat(name).st_mode & 0o777 for name in glob.glob(HOME + "/update-backups/*/*.db") + [HOME + "/auth.db"]}
check(all(mode & 0o077 == 0 for name, mode in modes.items() if name.endswith("auth.db")), "nobody else can read who may sign in, in the copies either")

# Nothing of all that touched what the unit starts. A stop that was asked for is one.
check(run("sha256sum", PLACE + "/headcount") == launcher, "the installed program is the one it was")
run("systemctl", "restart", "headcount")
until(serves, "started again from the unit, it serves")
say(run("sudo", "-u", "headcount", PLACE + "/headcount", "stop"))
until(lambda: run("systemctl", "show", "headcount", "-p", "ActiveState", "--value") == "inactive", "asked to stop, the server and its service end")
print("--- the journal\n" + journal())
