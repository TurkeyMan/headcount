"""How do the clients save a sign-in they renew? Each runs with an invented, expired sign-in in a network of its own, in which only a stand-in answers.
Prints what happened to the files of its profile, by strace. No real sign-in, and nothing leaves the machine. Usage: renewal.py <codex <default|linked|bound>|agy>, run in `unshare -rn`."""
import base64, http.server, json, os, re, ssl, subprocess, sys, tempfile, threading, time
which = sys.argv[1]; top = tempfile.mkdtemp(prefix="renewal-", dir="/var/tmp"); home = top + "/home"; os.mkdir(home)
subprocess.run(["ip", "link", "set", "lo", "up"], check=True)
def sh(*a): subprocess.run(a, check=True, capture_output=True)
names = ["api.anthropic.com", "platform.claude.com", "console.anthropic.com", "claude.ai", "auth.openai.com", "chatgpt.com", "api.openai.com", "oauth2.googleapis.com", "cloudcode-pa.googleapis.com", "daily-cloudcode-pa.googleapis.com", "www.googleapis.com", "antigravity.google", "localhost"]
sh("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", top + "/cak", "-out", top + "/c", "-days", "2", "-subj", "/CN=standin-ca", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign")
open(top + "/ext", "w").write("subjectAltName=" + ",".join("DNS:" + n for n in names) + "\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n")
sh("openssl", "req", "-newkey", "rsa:2048", "-nodes", "-keyout", top + "/k", "-out", top + "/csr", "-subj", "/CN=standin"); sh("openssl", "x509", "-req", "-in", top + "/csr", "-CA", top + "/c", "-CAkey", top + "/cak", "-CAcreateserial", "-days", "2", "-extfile", top + "/ext", "-out", top + "/leaf")
def jwt(exp): e = lambda o: base64.urlsafe_b64encode(json.dumps(o).encode()).decode().rstrip("="); return e({"alg": "none"}) + "." + e({"exp": exp, "email": "nobody@example.com", "https://api.openai.com/auth": {"chatgpt_account_id": "acc", "chatgpt_plan_type": "plus", "chatgpt_user_id": "u"}}) + ".c2ln"
asked = []; used = []
class H(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def answer(self):
        n = int(self.headers.get("Content-Length") or 0); body = self.rfile.read(n).decode(errors="replace"); p = self.path.split("?")[0]; asked.append((time.time(), self.headers.get("Host"), self.command, p))
        if "token" in p:
            time.sleep(0.3); later = int(time.time()) + 36000
            code, b = 200, {"token_type": "Bearer", "access_token": "standin-access-2" if which == "claude" else jwt(later), "refresh_token": "standin-refresh-2", "id_token": jwt(later), "expires_in": 36000, "scope": "user:inference user:profile"}
            # As the real ones do: a sign-in is renewed once, and what was used before is refused.
            old = (re.search(r"standin-refresh-\d", body) or [body[:80]])[0]; again = old in used; used.append(old)
            if again and which != "agy": code, b = 400, {"error": "invalid_grant", "error_description": "refresh_token_reused"}
        else: code, b = 400, {"type": "error", "error": {"type": "invalid_request_error", "message": "stand-in"}}
        b = json.dumps(b).encode(); self.send_response(code); self.send_header("Content-Type", "application/json"); self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)
    do_GET = do_POST = do_PUT = do_HEAD = answer
s = http.server.ThreadingHTTPServer(("127.0.0.1", 443), H); c = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); c.load_cert_chain(top + "/leaf", top + "/k"); s.socket = c.wrap_socket(s.socket, server_side=True); threading.Thread(target=s.serve_forever, daemon=True).start()
env = {"PATH": os.environ["PATH"], "HOME": home, "LANG": "C.UTF-8", "NODE_EXTRA_CA_CERTS": top + "/c", "SSL_CERT_FILE": top + "/c", "CODEX_CA_CERTIFICATE": top + "/c", "DISABLE_TELEMETRY": "1", "DISABLE_AUTOUPDATER": "1", "DISABLE_ERROR_REPORTING": "1", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"}
def kept(f): d = json.load(open(f)); return (d.get("claudeAiOauth") or {}).get("refreshToken") or (d.get("tokens") or {}).get("refresh_token")
def prepare(profile, how):
    os.makedirs(profile, exist_ok=True)
    if which == "claude": f = profile + "/.credentials.json"; d = {"claudeAiOauth": {"accessToken": "standin-access-1", "refreshToken": "standin-refresh-1", "expiresAt": 1000, "scopes": ["user:inference", "user:profile"], "subscriptionType": "max"}}
    else: f = profile + "/auth.json"; d = {"auth_mode": "chatgpt", "OPENAI_API_KEY": None, "tokens": {"id_token": jwt(1000), "access_token": jwt(1000), "refresh_token": "standin-refresh-1", "account_id": "acc"}, "last_refresh": "2020-01-01T00:00:00Z"}
    real = f
    if how == "link": os.mkdir(top + "/shared"); real = top + "/shared/signin.json"; os.symlink(real, f)
    json.dump(d, open(real, "w")); os.chmod(real, 0o600); return f, real
def run(name, profile, how="plain", before=()):
    f, real = prepare(profile, how); asked.clear(); e = dict(env)
    if which == "claude":
        if name != "default": e["CLAUDE_CONFIG_DIR"] = profile
        cmd = ["claude", "-p", "hi", "--model", "haiku"]
    else: e["CODEX_HOME"] = profile; cmd = ["codex", "exec", "--skip-git-repo-check", "hi"]
    print("####", which, name, how, flush=True); log = top + "/trace"
    try: r = subprocess.run([*before, "strace", "-f", "-qq", "-s", "200", "-e", "trace=open,openat,creat,rename,renameat,renameat2,link,linkat,symlink,symlinkat,mkdir,mkdirat,rmdir,unlink,unlinkat,ftruncate,chmod,fchmodat", "-o", log, "timeout", "25", *cmd], cwd=home, env=e, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=40); print("exit", r.returncode, (r.stdout + r.stderr)[-300:].replace("\n", " | "))
    except subprocess.TimeoutExpired: print("took too long")
    print("asked:", sorted({(h, m, p) for _, h, m, p in asked})); print("the sign-in now holds", kept(f), "| it is", "a link" if os.path.islink(f) else "a file", "| the shared one holds", kept(real))
    seen = []
    for l in open(log, errors="replace"):
        if (".credentials" in l or "auth.json" in l or ".lock" in l or "signin.json" in l or ".claude.json" in l) and "ENOENT" not in l and ("O_WRONLY" in l or "O_RDWR" in l or not re.search(r"open(at)?\(", l)):
            l = re.sub(r"^\d+\s+", "", l.strip()).replace(top, "~~"); l not in seen and seen.append(l)
    print("\n".join("   " + l[:230] for l in seen[:45])); print("    top of the profile:", sorted(os.listdir(profile)), "beside it:", sorted(os.listdir(os.path.dirname(profile))), flush=True)
def together():
    # Two sessions, each with a profile of its own, and the sign-in they share as the server arranges it. Both find it expired at once.
    claude = which == "claude"; root = home + ("/.claude" if claude else "/.codex"); f, _ = prepare(root, "plain"); meet = root + "/headcount"; os.makedirs(meet); runs = []
    if claude: os.mkdir(meet + "/claude")
    else: os.rename(f, meet + "/auth.json"); os.symlink("headcount/auth.json", f); open(root + "/auth.lock", "w").close()
    for n in "12":
        own = top + "/own" + n; os.mkdir(own); e = dict(env); b = ["bwrap", "--dev-bind", "/", "/"]
        if claude: b += ["--bind", own, meet + "/claude", "--bind", f, meet + "/claude/.credentials.json"]; e["CLAUDE_CONFIG_DIR"] = meet + "/claude"; cmd = ["claude", "-p", "hi", "--model", "haiku"]
        else: os.symlink("headcount/auth.json", own + "/auth.json"); b += ["--bind", own, root, "--bind", meet, root + "/headcount", "--bind", root + "/auth.lock", root + "/auth.lock"]; cmd = ["codex", "exec", "--skip-git-repo-check", "hi"]
        runs.append((own, subprocess.Popen([*b, "timeout", "40", *cmd], cwd=home, env=e, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)))
    if not claude: runs.append((root, subprocess.Popen(["timeout", "40", "codex", "exec", "--skip-git-repo-check", "hi"], cwd=home, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)))
    print("####", which, "together"); said = [(o, x.communicate()[0], x.returncode) for o, x in runs]
    for o, t, c in said: print(o.replace(top, "~~"), "exit", c, t[-250:].replace("\n", " | ")); print("   own:", sorted(os.listdir(o)))
    print("renewed with:", used, "| now", kept(f), "| it is", "a link" if os.path.islink(f) else "a file", "| meeting place:", sorted(os.listdir(meet)))
    good = used == ["standin-refresh-1"] and kept(f) == "standin-refresh-2"; print("RESULT", which, "good" if good else "BAD"); sys.exit(not good)
def gemini(name, token):
    cli = home + "/" + name + "/.gemini/antigravity-cli"; os.makedirs(cli); f = cli + "/antigravity-oauth-token"; open(f, "w").write(json.dumps(token)); os.chmod(f, 0o600); used.clear(); asked.clear(); log = top + "/trace-" + name
    r = subprocess.run(["bwrap", "--dev-bind", "/", "/", "--bind", f, f, "strace", "-f", "-qq", "-s", "200", "-e", "trace=%file", "-o", log, "timeout", "15", "agy", "-p", "hi"], cwd=home, env=dict(env, HOME=home + "/" + name), stdin=subprocess.DEVNULL, capture_output=True, text=True)
    print("####", name, "exit", r.returncode, (r.stdout + r.stderr)[-300:].replace("\n", " | ")); print("asked", sorted({(h, p) for _, h, m, p in asked}), used); print("the file now:", open(f).read()[:300])
    print("\n".join("   " + re.sub(r"^\d+\s+", "", l.strip()).replace(top, "~~")[:200] for l in open(log, errors="replace") if "oauth-token" in l)[:3000])
if which == "agy":
    t = {"access_token": "standin-access-1", "token_type": "Bearer", "refresh_token": "standin-refresh-1", "expiry": "2020-01-01T00:00:00Z"}
    gemini("plain", t); gemini("wrapped", {"token": t, "auth_method": "consumer"}); sys.exit()
way = sys.argv[2]
if way == "together": together()
if way == "default": run("default", home + ("/.claude" if which == "claude" else "/.codex"))
if way == "linked": run("linked", top + "/linked/work", "link")
if way != "bound": sys.exit()
# The sign-in as a file mounted by itself, as in a sandbox that shows no more of the folder.
p = top + "/bound/work"; prepare(p, "plain"); b = ("bwrap", "--dev-bind", "/", "/", "--bind", p + ("/.credentials.json" if which == "claude" else "/auth.json"), p + ("/.credentials.json" if which == "claude" else "/auth.json")); run("bound", p, "plain", b)
