"""A stand-in for the Codex client, for showing what a test server would find. It knows no provider and goes nowhere.
Like the real client it is started as `<client> app-server` and asked for its account. Like the real client it looks for its sign-in
in the folder CODEX_HOME names, and when none is named it finds "the machine's own" by itself, whatever home the environment gives:
here that is the folder written in machine-codex-home.txt beside this file, which the test plants. A sign-in is a file auth.json
with a made-up mark in it; nothing else counts. Where it looked (named or machine, never the path) is added to looked.txt beside this file."""
import json, os, sys
here = os.path.dirname(os.path.abspath(__file__))
if sys.argv[1:2] != ["app-server"]: sys.exit(0)
def account():
    named = os.environ.get("CODEX_HOME")
    try: folder = named or open(os.path.join(here, "machine-codex-home.txt"), encoding="utf-8").read().strip()
    except OSError: folder = None
    found = False
    try: found = "made_up" in json.load(open(os.path.join(folder, "auth.json"), encoding="utf-8"))
    except Exception: pass
    with open(os.path.join(here, "looked.txt"), "a", encoding="utf-8") as f: f.write("%s %s\n" % ("named" if named else "machine", "found" if found else "none"))
    return {"type": "made-up", "planType": "made-up"} if found else None
for line in sys.stdin:
    try: m = json.loads(line)
    except Exception: continue
    if "id" not in m: continue
    method = m.get("method")
    if method == "initialize": reply = {"result": {"userAgent": "stand-in"}}
    elif method == "account/read": reply = {"result": {"account": account()}}
    elif method == "model/list": reply = {"result": {"data": []}}
    else: reply = {"error": {"code": -32601, "message": "The stand-in does not do that."}}
    sys.stdout.write(json.dumps({"id": m["id"], **reply}) + "\n"); sys.stdout.flush()
