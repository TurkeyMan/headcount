# Codex shell access

The default remains `confined` (`workspace-write`). To run trusted Codex workers with the host user's ordinary shell access, the operator sets this in the actual host launch environment:

```powershell
$env:HARNESS_CODEX_SANDBOX = 'full'
```

Then perform the normal graceful host restart from that environment. The cmd launcher equivalent is `set HARNESS_CODEX_SANDBOX=full`. This source change does not edit the launcher or activate the setting. HostOptions.codexSandbox accepts the same `full` or `confined` values; invalid values fail Host construction. Each Host snapshots its choice, for all Codex roles/accounts it launches. Claude is unchanged.

Full mode sends `sandbox: "danger-full-access"` on thread start/resume and `{type:"dangerFullAccess"}` on every turn. It omits the confined Windows-backend and workspace-network overrides. `HARNESS_CODEX_NETWORK=off` and `HARNESS_CODEX_WINDOWS_SANDBOX` apply only to confined mode; they do not impose isolation in full mode. Approval policy remains `never`. Managed policy and OS permissions still apply; there is no fallback to another mode on refusal. The prompt, transcript, host log and workspaceView identify the configured mode, not independently observed access.

This removes Codex shell confinement: commands run with the app-server/host identity's OS access, potentially including all that user's files, Git configuration, credentials and network. It is appropriate only for workers trusted as the host user. It neither changes Windows ownership nor guarantees that the host user has a working GitHub login. Harness tool authorization and external native-app approval are separate. Workdir lists remain useful task context, but are not shell write limits in full mode.

Rollback: set `HARNESS_CODEX_SANDBOX=confined` (or unset it), gracefully stop the full-mode host and its running workers, and restart from the confined environment. Changing an environment variable alone does not revoke an active full-access process. Rollback cannot undo files modified, actions taken or credentials accessed while full mode was active.

Supported protocol evidence: Codex CLI 0.177.3, pinned [config schema](https://raw.githubusercontent.com/openai/codex/rust-v0.177.3/codex-rs/core/config.schema.json), SandboxMode includes `danger-full-access`; installed generated v2 SandboxPolicy includes `dangerFullAccess`. Windows backend values elevated/unelevated/mxc are a separate setting, not the full-access switch.

Model-free tests exercise real Host start/resume and turn options, defaults, invalid settings, environment snapshotting, logs/prompts and unchanged confined network behavior. They do not prove native Windows identity or GitHub authentication. After review and operator activation, qualify in a newly launched disposable worker: record non-secret whoami/version; create an owned disposable repository and linked worktree, commit a harmless file there, run `gh api user --jq .login` (no token commands), remove that owned worktree and repository. Retain raw output and stop on an actual refusal. Never alter shared main or its worktrees for this check. No credential copying or extra sign-in is required if the host user's existing secure login works.

## GitHub CLI on Windows

The Windows credential store follows the shell process's logon token. A confined worker can inherit the operator's profile path while running as `CodexSandboxOnline`, so `gh` can see the configured login name and still fail with HTTP 401. Start Serve through the operator's normal launcher and signed-in Windows account when using full mode to share that account's existing `gh` login. Setting the variable in a separate terminal does not affect a running host. [Microsoft credential lookup](https://learn.microsoft.com/en-us/windows/win32/api/wincred/nf-wincred-credreada)

For GitHub publication acceptance, use a normal worker session and a disposable checkout of the authorized repository. After `gh api user --jq .login` succeeds, push a fresh test branch with a harmless commit using `git push` and open a draft with `gh pr create --draft --repo OWNER/REPO --base BASE --head BRANCH --title TITLE --body BODY`. Verify the reported PR head matches the pushed commit and record the session, branch, SHA and PR URL. A successful API identity check alone does not verify Git HTTPS transport or write access. [GitHub CLI pull request creation](https://cli.github.com/manual/gh_pr_create)
