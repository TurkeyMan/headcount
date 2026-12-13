# T-87 company context seam

Base: `5192f7b07c027de4be8f1ca6a691fe309259dd10`. Preparation only;
no multi-company production scheduler, registry, schema or account migration.

`new Harness(new DB(new CompanyContext(home, id?)))` binds a database and
all derived file consumers to one immutable context. Roots use `path.resolve`;
default fixture identities hash the normalized root (case-insensitive on Windows).
These identities change on relocation and do not resolve symlink/junction aliases.
A future registry must supply a stable explicit ID and enforce root uniqueness.
Never use a bare ticket/session/account ID as a cross-company key.

`Harness.context` exposes `id`, `home`, `dbPath`, `homesDir`, `logsDir`,
`attachmentsDir`, `vaultDir`, `recordsDir`, `accountsDir`, `configPath`,
`hostAlivePath`, and `hostRestartPath`. It creates no files itself.
`context.childEnv(accountEnv)` overrides inherited `HARNESS_HOME` and
`HARNESS_COMPANY` after resolving the account environment. Claude, Codex and
account probes use it; Codex forwards both variables to its MCP child.
The child default reconstructs its context from those variables.
MCP identification rejects an explicitly mismatched company ID or normalized
home before resolving local session IDs/tokens; absent legacy variables remain valid.

`new Harness()`, `new DB()` and the compatibility `DATA_DIR` export retain
import-time `HARNESS_HOME` selection, falling back to the repository's `data`.
`new DB(string)` (including `:memory:`) retains the legacy separate DB-file
override with default file roots; use `DB(context)` for company runtime isolation.
An existing persisted `home_dir` or explicit account profile path is preserved;
this seam does not relocate stored paths or duplicate sign-in quota.

## Complete DATA_DIR inventory at the base

| Module | Consumers now bound to owner context |
| --- | --- |
| db | Default SQLite path and root creation |
| harness | Account config defaults; attachment staging, placement and reads; vault store/lookup |
| host | Heartbeat/stop file; transcript logs; new session homes; child environment |
| mcp | Tool transcript logs via `ctx.h.context` |
| cli | Config, initialization/status messages, transcript lookup |
| web | Heartbeat and transcript lookup via supplied Harness |
| accounts | Claude probe cwd and both provider environments |

The eighth module is the new `company.ts` context owner. No runtime consumer
imports `DATA_DIR` now. Account-refresh in-flight deduplication is scoped by
Harness object and account ID, avoiding collisions between company-local IDs.
Shared sign-in admission/holds remain T-89's responsibility.

## Unlanded adapters and lifecycle

T-7 candidate `40d70070b91d7bf3eb6ae5a4fbcf42bd2b828fd1` and T-66
`035ce02b1605b008b5cba8ad97e745c81eb64166` are absent from this base and are
not integrated here. Adapt T-7 record read/write/import/sweep/compression and
final vault operations to the owning context's `recordsDir`/`vaultDir`, preserving
plain `.jsonl` and dormant `.jsonl.zst` parts, synchronous writes, final Codex
capture and idempotent Claude import. Never backfill/compress live records as a test.

Adapt all T-66 control-file operations (including CLI/web/tool paths) to the
owning context; preserve PID matching, drain/freeze/checkpoint, clean/unclean
recovery, active prompts, pending delivery claims and restart semantics. Retain
`ended_at`, `switch_json`, and `active_prompt` together in combined Session types.
At this base only `host.alive` exists; `hostRestartPath` and `recordsDir` reserve
explicit locations for later adapters. They do not implement candidate behavior.
Per-home control files are not global admission locks. One future process-wide
authority must fence competing hosts and coordinate all queues (T-89/T-92).

## Verification and remaining activation gates

Executed here: `node --disable-warning=ExperimentalWarning test/company.ts`,
`npm test` (35 checks), `npm run typecheck`, and `git diff --check` pass.
The model-free context suite uses two disposable DBs with colliding session,
attachment, vault and account IDs, stubbed provider turns (no host start/tick),
distinct stored files, child env construction, token rejection, heartbeat-stop
isolation, account-refresh overlap and default-home regression.

NOT RUN here: actual child DB reconstruction and concurrent constructor checks.
Node `spawnSync(process.execPath, ['--version'])` returned `EPERM`, status `null`.
No policy bypass or alternate launcher was attempted. A permitted reviewer
execution surface must run, from this checkout:

```
node --disable-warning=ExperimentalWarning test/company.ts --children
node --disable-warning=ExperimentalWarning test/company-open.ts 5
```

First command must additionally print `PASS child process DB reconstruction`.
Second must print `PASS 20 disposable constructor groups`: five rounds each of
four synchronized opens of one existing DB and two distinct-home opens, for both
current-schema and missing-legacy-column fixtures. Each child has a 15-second
bound and reports exact failure/stack; launch denial stops the diagnostic.
This detects T-91's WAL-before-busy-timeout/schema constructor race; T-87 does
not repair it. Any failure remains a T-92 activation blocker and goes to T-91.
No startup invariant currently excludes concurrent host/web/MCP opens.

Independent code review and T-92's real child/concurrent-open/integrated
records/lifecycle/authority proof are required before activation. No launch is claimed.
