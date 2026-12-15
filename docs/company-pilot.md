# Dormant secondary-company pilot

This checkpoint contains the company-bound runtime and disposable verification for a single operator-enrolled worker turn. Ordinary Serve, daemon, web and the CLI expose no pilot entry. Serve ignores both `companyPilotPath` and `--pilot`.

## What it does

- It binds to a secondary company that the Serve company registry has already validated. It opens its own database handle and its own Host on that company's context. The web keeps its fenced handle, so the secondary action table is unchanged.
- The pilot Host is never started. It has no scheduler tick, no recovery requeue, and no wake-ups, nudges, sweeps, broadcasts, usage probes or landings. Each request runs at most one turn.
- Both hosts share one cap. Serve's own host counts the pilot's turn against its `maxConcurrent`. The pilot admits a turn only when it holds nothing, the shared cap has a free slot, and Serve's operator pause ("pause all agents") is off.
- Child homes, logs, records, tools and guidance all belong to the secondary company. Serve's `HARNESS_WORKER_WORKDIRS` grants do not apply.
- Every reference the pilot writes outside the company database carries the company: `beautifulcode/S-1`, `beautifulcode/T-4`, `beautifulcode/@alex`. That covers the operator log, Serve log lines and event payloads. IDs inside the company database stay as they are. The pilot writes nothing to the Serve company's database.

## Fixture controls

The disposable tests construct the runtime directly and create control records outside every company home. These controls have no production entry.

| Path | Meaning |
| --- | --- |
| `pilot.json` | The binding: `{ "version": 1, "company", "operator", "worker", "ticket", "project", "workdir", "account", "model", "enrollment" }` |
| `requests/<request>.json` | One request for the current enrollment. A spent enrollment cannot launch again. |
| `consumed/<request>.json` | Written exclusively before a request is read or acted on. A consumed request is never acted on again. |
| `enrollments/<enrollment>.json` | Written exclusively, in the same step that queues the turn and before any runtime exists. A spent enrollment never starts another turn, whatever the request ID, Serve restart or database restore. |
| `occupied/<company>-S-<n>.json` | Written with the enrollment. Removed after confirmed application completion and successful Host bookkeeping. While it exists, the pilot holds one shared slot. |
| `released/<company>-S-<n>.json` | Fixture reconciliation record for an unresolved session. |
| `disabled` | While present, every request is refused and a running pilot turn is stopped. The pilot stays off until the next Serve start. |
| `pilot-log.jsonl` | Append-only outcomes (see below). |

Log events:

- `enabled`;
- `stale`: a request present at startup, never launched;
- `consumed`, then exactly one of:
  - `denied` (binding, account or worker checks);
  - `held` (Serve's operator pause);
  - `capacity` (the shared cap is full);
  - `occupied` (an unresolved earlier turn holds the slot);
  - `started`, followed by `finished` (status and error) or `unresolved`;
- `replayed`;
- `disabled`;
- `released`.

A refusal spends the request but not the enrollment.

## A request runs only if

- every field, including the enrollment, matches `pilot.json`, and that enrollment is unspent;
- Serve's operator pause is off, no pilot turn or unresolved occupancy holds the slot, and the shared cap has room;
- the account exists, is enabled and is a `config_dir` sign-in. Its directory must not be the machine's default Claude or Codex sign-in, and must not be any config directory another company in this Serve uses;
- the account is not held for a usage limit, and no recent successful usage reading shows the model's window at 100%. The pilot never refreshes usage itself;
- the worker is an active agent;
- the ticket is open, assigned to that worker and in the named project;
- the worker's open tickets grant exactly the named workdir, its role grants no extra folders, and that workdir is outside every company home;
- no other session of that company is mid-turn, the worker's session is on no other ticket, its existing account, runtime and model match the enrollment, and it has no pending switch or handover.

A new session is pinned to the named account and model as an explicit pair. Nothing selects, substitutes or falls back. A turn that fails, hits a limit or is interrupted keeps its queued input, but nothing runs it until the operator enrolls and requests again.

## Unresolved turns

If Serve dies mid-turn, or the turn's outcome is unknown, the occupancy record stays. So does any session the company database shows as mid-turn. Either one holds one slot of the shared cap, so Headcount runs one turn fewer, and blocks further pilot starts. This is deliberate: stopping Serve does not prove that the worker's process tree exited, so the slot stays taken until someone confirms the worker's processes are gone.

The fixture reconciliation helper frees the slot without touching the database. The next explicit request can resume a reconciled session. A company database restore leaves occupancy and spent enrollments in the external directory.

## Protected integration requirements

- Bind the startup inputs and operator directory to a trusted launch path and expected owner. Verify that actual worker identities cannot modify controls or manufacture settlement records.
- Preserve shared capacity if an enabled pilot cannot reconstruct its binding or read its occupancy, or refuse primary startup until reconciliation. Exercise restart with existing occupancy and a failed bind before wiring protected activation.
- Qualify the dedicated sign-in and alternate launcher inventory. A different config directory alone cannot prevent another process from using the same credential.
- The stub tests establish child launch inputs and application completion. They provide no process-tree exit receipt, native sandbox qualification or production smoke evidence. Keep the one live attempt disarmed until the protected boundary is verified, with release and re-enrollment unavailable for that attempt.
