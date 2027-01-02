# Put the D server on a Linux machine that people reach over the internet

This installs the released program under systemd, and puts it behind [Caddy](https://caddyserver.com), which holds
the HTTPS certificate. These are the ports:

| Port | Open to | What is there |
|---|---|---|
| 443 | everyone | the web client: pages only |
| 4780 | everyone | the server, for the web client and the apps. It answers nobody who is not signed in |
| 4781 | the machine itself | the server as Caddy reaches it |
| 4782 | the machine itself | the web client as Caddy reaches it |

**Never open 4781 to the network**, neither in the firewall nor through a tunnel or another proxy that skips the settings
below.

You need an x86-64 machine with systemd and glibc 2.35 or later (Debian 12, Ubuntu 22.04 or newer), and a name such
as `headcount.example.com` that points to it. Open 443, 4780 and the port you administer the machine by. Leave 443 open even
without the web client: Caddy gets its certificate there.

## 1. Install the program

Give Headcount a user of its own. Its agents run commands as that user, so it must not be root or be able to use sudo.

```sh
sudo useradd --create-home --shell /bin/bash headcount
sha256sum -c headcount-<version>-linux-x64.tar.gz.sha256
sudo tar xzf headcount-<version>-linux-x64.tar.gz -C /opt
sudo tee /opt/headcount/headcount.conf >/dev/null <<'END'
serve_home = /home/headcount/companies
port = 4781
END
sudo chown -R headcount:headcount /opt/headcount
```

The user owns the folder because the server puts its own updates there.

Install `git`, `bubblewrap` and the agents' own programs, such as Claude Code, and sign in to them as this user:
`sudo -iu headcount`, then `claude`.

## 2. Start it

```sh
sudo cp /opt/headcount/headcount.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now headcount
journalctl -u headcount -f
```

The server keeps each agent to its own folders with bubblewrap. An agent sees its home, the folders it was given, the
repositories of its projects, the system's programs and the sign-in of its own client. It does not see other agents'
homes, the databases or `headcount.conf`. What its client keeps, such as transcripts and settings, is in the agent's own
home and not in `~/.claude`, `~/.codex` or `~/.gemini`. Two limits to that:

- Agents on one account share its sign-in, and can read it. The server keeps it where each of them finds what another has
  renewed: a folder `headcount` in `~/.claude` and `~/.codex`, to which Codex's `auth.json` is then a link.
- Agents have the machine's network, so they reach what listens on it.

To let every agent read something more, such as a shared toolchain, name it: `agent_readable = ["/opt/toolchain"]`. When
bubblewrap is missing or does not work, no agent runs and the journal says why. Ubuntu 24.04 forbids it to ordinary users
until `kernel.apparmor_restrict_unprivileged_userns` is 0. `agent_isolation = off` runs them without
it; they can then read and change everything this user can, the databases and all sign-ins included.

In a container, such as one of LXC, an agent may not be allowed a process list of its own, and would see in the container's
what other programs were started with. The journal says so, and no agent runs until the container's list hides them. Have
that done at each start of the server, with `sudo systemctl edit headcount`:

```ini
[Service]
ExecStartPre=+/bin/mount -o remount,hidepid=invisible /proc
```

Up to 100 agents work at once, in all companies together. On a small machine, say in `headcount.conf` how many it can bear,
such as `max_agents = 20`. Agents above the limit wait for a place.

The server takes up a change to the file within seconds, and no agent is stopped for it. An administrator can change most
settings from the app too: it writes them to the file, and leaves your comments and the other lines as they are. What names
programs or folders on the machine, or confines agents to theirs, is changed in the file only. A few settings, such as the
ports, count from the next start.

## 3. Make the first sign-in, before the server is public

A new server is set up only from the machine it runs on, and not at all once it has a public address. This founds the
company and makes its first person, who is also the server's administrator. Change the three names, and choose a long
password: it has at least 12 characters, and it is all that stands between the internet and your agents.

```sh
cat >setup.py <<'END'
import getpass, json, urllib.request
person = {"company": "Company name", "name": "Your Name", "username": "you"}
person |= {"password": getpass.getpass(), "mode": "token"}
request = urllib.request.Request("http://127.0.0.1:4781/api/auth/setup", json.dumps(person).encode(), {"Content-Type": "application/json"})
print("Done" if urllib.request.urlopen(request).status == 200 else "Refused")
END
python3 setup.py
```

## 4. Make it public

Add the address people reach the server by to `/opt/headcount/headcount.conf`, then restart it with
`sudo systemctl restart headcount`:

```
public_origin = https://headcount.example.com:4780
```

From then on the server has no pages, and says nothing to anyone who is not signed in. Only four things are answered:

- a request with a token this server gave out; one that has ended is told so with `401`;
- a well-formed sign-in, right or wrong. After five wrong ones an address is told once to wait, and then gets no answer
  until its wait is over: a minute at first, twice as long each time, up to an hour;
- a browser asking whether a page listed in `allowed_origins` may sign in;
- another server with a company that has access to one here, which shows its key for that.

Everything else gets a `404` with nothing in it, which the proxy turns into a dropped connection.

Install [Caddy](https://caddyserver.com/docs/install#debian-ubuntu-raspbian), and make this its `/etc/caddy/Caddyfile`:

```
{
	auto_https disable_redirects
}

https://headcount.example.com:4780 {
	reverse_proxy 127.0.0.1:4781 {
		@nobody {
			status 404
			header !Content-Type
		}
		handle_response @nobody {
			abort
		}
	}
	handle_errors {
		abort
	}
}

# Whoever asks for another name gets nothing either.
https://, https://:4780 {
	abort
}
```

Then `sudo systemctl reload caddy`. Another proxy will do if it replaces `X-Forwarded-For` or adds the caller's address
at its end: wrong passwords are counted by the last address in it.

Check it from another machine. Both commands must end with an error:

```sh
curl https://headcount.example.com:4780/
curl --max-time 5 http://headcount.example.com:4781/
```

## 5. Let people in

The desktop and Android apps ask for the server's address, which is `https://headcount.example.com:4780`, and sign in to it.

For browsers, the server can also serve the web client, on a port of its own that has nothing else on it. Anyone can load
its pages, and they show only a sign-in. The client is not part of the release and is updated by itself. Fetch it:

```sh
sudo git clone https://github.com/TurkeyMan/headcount-web /opt/headcount-web
```

say in `headcount.conf` where its pages are, and from which address a page may sign in, and restart the server:

```
web_dir = /opt/headcount-web/src/web
web_port = 4782
allowed_origins = https://headcount.example.com
```

and give Caddy one more site:

```
https://headcount.example.com {
	reverse_proxy 127.0.0.1:4782
}
```

People then open `https://headcount.example.com`, and the pages know by themselves where the server is.

A web server you already have can serve the client instead, since it is only files. Leave out `web_dir` and `web_port`, serve
`src/web` with `/` sent on to `/app/`, and put a file `app/server.json` there that says where the server is:
`{ "address": "https://headcount.example.com:4780" }`. The site's address must be in `allowed_origins`.

To update the client, run `sudo git -C /opt/headcount-web pull --ff-only`. The server does not need to be restarted.

## Update it

An administrator installs a new release from the client, or uploads an archive there. On the machine itself:

```sh
sudo -u headcount /opt/headcount/headcount update headcount-<version>-linux-x64.tar.gz --sha256 <sum>
sudo systemctl restart headcount
```

The server looks for a new release every six hours and tells the administrators. They can have it installed without
being asked, or have the server not look at all. When it installs one, it restarts as soon as no agent is working, and after
four hours in any case. Agents that were working carry on afterwards. A version that failed, or that somebody went back
from, is not installed by itself again.

Either way the databases are copied to `update-backups` in the serve home just before the new version first runs, and it
is then on trial for a minute. When it does not work, the version before it is started again, on the data as it is by then.
If that does not run on it, the copies are put back, and what they replace stays beside them, with `.replaced-` in its name. The server stays down until
that is done: when it cannot be, for want of room for instance, the journal says why, and it is tried again every half minute.
`headcount update --back` returns to the version before at any later time.

To put copies back by hand, with the server stopped:

```sh
sudo -u headcount /opt/headcount/headcount restore /home/headcount/companies/update-backups/<folder>
```

The three latest copies are kept, and they are for updates only. Back up `/home/headcount/companies` as you would any
other data.

The program in `/opt/headcount` itself only keeps the server running. Updates go into `versions` below it and leave it as
it is, so that a failed one cannot keep the service from starting. To renew it as well, stop the service, unpack a newer
archive over the folder as in step 1, and start the service.

## Move companies here from another machine

Companies that a server on another machine has, on Windows for instance, can be moved here whole:

1. Stop the server there, and leave it stopped: the two must never run the same companies.
2. Copy its serve home, with everything in it, to where `serve_home` points here, and give it to the server's user:
   `sudo chown -R headcount: /home/headcount/companies`.
3. With the service here still stopped, have the companies live in their new place, and then start it:

```sh
sudo -u headcount /opt/headcount/headcount settle
sudo systemctl start headcount
```

It says what it did, and which granted folders were taken off their lists because they are not on this machine. Grant
others where they are needed. It needs `git` for the agents' worktrees, and names those that git cannot work with: repair
or remove them and run it again. It can also be run again when it was cut short.

The agents' sign-ins do not come along: sign in to them as in step 1. The machine that was left keeps
all it had, so going back is stopping this server and starting that one, without what was done here since.
