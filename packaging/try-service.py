#!/usr/bin/env python3
"""Install the Linux archive in dist/ under systemd as docs/install-linux.md says, and take it through updates.

For a computer that is thrown away afterwards: it makes a user and a service, and needs to be root. What stands in for
newer versions is the same program behind a script that says another version and, where it is to fail, does so.
"""
import glob, hashlib, json, os, shutil, sqlite3, subprocess, sys, tempfile, time, urllib.error, urllib.request

PLACE, HOME, URL = "/opt/headcount", "/home/headcount/companies", "http://127.0.0.1:4781"
DATA = HOME + "/company/harness.db"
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


def ask(path, body=None):
    headers = {"Content-Type": "application/json"} | ({"Authorization": "Bearer " + token} if token else {})
    try:
        return json.load(urllib.request.urlopen(urllib.request.Request(URL + path, body and json.dumps(body).encode(), headers), timeout=10))
    except (OSError, ValueError):
        return None


def serves():
    """Whether the server answers the person who was signed in at the start, from the company made then."""
    return ask("/api/auth/me") is not None and "Acme" in json.dumps(ask("/api/companies"))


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


def service():
    return run("systemctl", "show", "headcount", "-p", "MainPID", "--value")


os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
archive, = glob.glob("dist/headcount-*-linux-x64.tar.gz")
shutil.rmtree("fresh", ignore_errors=True)
os.mkdir("fresh")
run("tar", "-C", "fresh", "-xzf", archive)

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

# One that ruins the data: the version before it cannot run on that, and the copy is put back. A folder is in the way at
# first. No server runs until that is done, also when the service is started again.
os.mkdir(DATA + ".new")
update("0.4.0", f"""echo ruined >'{DATA}'; exit 1""")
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
kept = [name for name in glob.glob(DATA + ".replaced-*") if not name.endswith(("-wal", "-shm"))]
check(len(kept) == 1 and open(kept[0]).read() == "ruined\n", "what was ruined is kept beside them")
modes = {name: os.stat(name).st_mode & 0o777 for name in glob.glob(HOME + "/update-backups/*/*.db") + [HOME + "/auth.db"]}
check(all(mode & 0o077 == 0 for name, mode in modes.items() if name.endswith("auth.db")), "nobody else can read who may sign in, in the copies either")

# Nothing of all that touched what the unit starts. A stop that was asked for is one.
check(run("sha256sum", PLACE + "/headcount") == launcher, "the installed program is the one it was")
run("systemctl", "restart", "headcount")
until(serves, "started again from the unit, it serves")
say(run("sudo", "-u", "headcount", PLACE + "/headcount", "stop"))
until(lambda: run("systemctl", "show", "headcount", "-p", "ActiveState", "--value") == "inactive", "asked to stop, the server and its service end")
print("--- the journal\n" + journal())
