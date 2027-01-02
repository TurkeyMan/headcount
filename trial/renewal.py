"""How do the clients save a sign-in they renew? Each runs with an invented, expired sign-in in a network of its own, in which only a stand-in answers.
Prints what happened to the files of its profile, by strace. No real sign-in, and nothing leaves the machine. Usage: renewal.py <codex <default|linked|bound>|agy>, run in `unshare -rn`."""
import base64, http.server, json, os, re, ssl, subprocess, sys, tempfile, threading, time
which = sys.argv[1]; top = tempfile.mkdtemp(prefix="renewal-", dir="/var/tmp"); home = top + "/home"; os.mkdir(home)
subprocess.run(["ip", "link", "set", "lo", "up"], check=True)
def sh(*a): subprocess.run(a, check=True, capture_output=True)
names = ["api.anthropic.com", "platform.claude.com", "console.anthropic.com", "claude.ai", "auth.openai.com", "chatgpt.com", "api.openai.com", "localhost"]
sh("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", top + "/cak", "-out", top + "/c", "-days", "2", "-subj", "/CN=standin-ca", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign")
open(top + "/ext", "w").write("subjectAltName=" + ",".join("DNS:" + n for n in names) + "\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n")
sh("openssl", "req", "-newkey", "rsa:2048", "-nodes", "-keyout", top + "/k", "-out", top + "/csr", "-subj", "/CN=standin"); sh("openssl", "x509", "-req", "-in", top + "/csr", "-CA", top + "/c", "-CAkey", top + "/cak", "-CAcreateserial", "-days", "2", "-extfile", top + "/ext", "-out", top + "/leaf")
def jwt(exp): e = lambda o: base64.urlsafe_b64encode(json.dumps(o).encode()).decode().rstrip("="); return e({"alg": "none"}) + "." + e({"exp": exp, "email": "nobody@example.com", "https://api.openai.com/auth": {"chatgpt_account_id": "acc", "chatgpt_plan_type": "plus", "chatgpt_user_id": "u"}}) + ".c2ln"
asked = []
class H(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def answer(self):
        n = int(self.headers.get("Content-Length") or 0); self.rfile.read(n); p = self.path.split("?")[0]; asked.append((time.time(), self.headers.get("Host"), self.command, p))
        if "token" in p:
            time.sleep(0.3); later = int(time.time()) + 36000
            code, b = 200, {"token_type": "Bearer", "access_token": "standin-access-2" if which == "claude" else jwt(later), "refresh_token": "standin-refresh-2", "id_token": jwt(later), "expires_in": 36000, "scope": "user:inference user:profile"}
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
if which == "agy":
    # Where does it look for its sign-in, with no keyring to be had?
    log = top + "/trace"; r = subprocess.run(["strace", "-f", "-qq", "-s", "200", "-e", "trace=%file", "-o", log, "timeout", "15", "agy", "-p", "hi"], cwd=home, env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True); print("exit", r.returncode, (r.stdout + r.stderr)[-500:])
    seen = []
    for l in open(log, errors="replace"):
        m = re.search(r'"(' + re.escape(top) + r'/home[^"]*)"', l)
        if m and m.group(1) not in seen: seen.append(m.group(1))
    print("\n".join("   " + x.replace(top, "~~") for x in seen if re.search("token|oauth|cred|keyring|account|gemini/[^/]*$|antigravity-cli/[^/]*$", x))); print("left:", sorted(os.path.relpath(os.path.join(d, f), home) for d, _, fs in os.walk(home) for f in fs)[:80]); sys.exit()
way = sys.argv[2]
if way == "default": run("default", home + ("/.claude" if which == "claude" else "/.codex"))
if way == "linked": run("linked", top + "/linked/work", "link")
if way != "bound": sys.exit()
# The sign-in as a file mounted by itself, as in a sandbox that shows no more of the folder.
p = top + "/bound/work"; prepare(p, "plain"); b = ("bwrap", "--dev-bind", "/", "/", "--bind", p + ("/.credentials.json" if which == "claude" else "/auth.json"), p + ("/.credentials.json" if which == "claude" else "/auth.json")); run("bound", p, "plain", b)
