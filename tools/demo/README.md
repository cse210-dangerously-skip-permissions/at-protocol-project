# @trustlab/demo

Demos that run the project's backbone end to end against the local stack, for the final presentation.

- **Team:** Foundation
- **System:** Contracts & Integration (CTR)

AI agents: read [AGENTS.md](../../AGENTS.md) first.

## Backup-restore demo

```sh
npm run demo:restore                 # pauses for Enter between beats
npm run demo:restore -- --auto       # no pauses
npm run demo:restore:tmux            # the same, with each watcher's log in its own pane (needs tmux)
```

A ticket seller publishes tickets to its AT repo. Nobody is malicious: its database is restored from a backup, and the watchers notice that published history went backwards. The run resets the local Docker stack first, as the harness does, and leaves it running.

| Beat                    | What really happens                                                                       | Every watcher's verdict                                          |
| ----------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Selling tickets         | Tickets #1–#4 are published, then #5 refunds #2 with a signed withdrawal                  | `accept` (`extends-witness`)                                     |
| The nightly backup      | The PDS container is stopped, its Docker volume is archived, and the PDS is started again | (no audit)                                                       |
| More sales              | #6 (seat A12, the viewer's) and #7                                                        | `accept` (`extends-witness`)                                     |
| The restore             | The PDS is stopped, its volume is replaced with the backup, and the PDS is started again  | `conflict` (`truncated`) at #6                                   |
| The app keeps selling   | A late watcher starts; #6 and #7 are sold again, to other people                          | `conflict` (`rewritten`) at #6; the late watcher alone `accept`s |
| Your ticket at the door | The wallet shows what the watchers hold                                                   | —                                                                |

The predictions are ADR-007's 2026-12-05 amendment, written before the recorded runs, and the run checks each one. It prints a table of predicted against actual verdicts and exits 1 if any differs. The multi-watcher rules are ADR-003's 2026-12-05 amendment.

The three watchers are separate processes: the Compose witness container ("Venue") and two witness processes ("Marketplace" and "Fan's phone") on ports 2591 and 2592. The late watcher uses 2593. Each audit is a fresh consumer: a verified `getRepo` snapshot rebuilt in memory and checked against every watcher's checkpoints, which are verified against the key in the publisher's DID document.

Logs, the watchers' databases, and the PDS backup go to `demo-out/restore/`, which is ignored by git.

### What to say honestly

- **Tickets ride in the release payload.** The contract (ADR-004) defines a software release, so the show and seat go in `name`, `ticket` in `version`, and a hash of the holder in `checksum`. No holder's name is published. There is no contract change.
- **Watchers keep evidence, not content.** They prove that #6 and #7 were published and signed; they cannot restore them. Who acts on a verdict is ADR-003's 2026-12-05 amendment.
- **A watcher misses what happens while it reconnects.** The witness has no saved cursor yet (#78), so after each PDS restart the demo publishes a heartbeat on a separate stream until every watcher has stored one, and only then continues. The audit never reads that stream.
- **The long-running consumer does not handle a restore yet.** It reports `unknown` (`stale`) instead of a rollback (#199), so the demo audits with a fresh consumer.

## Code

| Path                      | What                                                                                           |
| ------------------------- | ---------------------------------------------------------------------------------------------- |
| `src/watchers.ts`         | `askWatcher` and `auditWithWatchers`: one verdict per watcher and a combined one               |
| `src/restore.ts`          | `runRestoreDemo`: the beats and the checks, with every side effect passed in as `RestoreSteps` |
| `src/report.ts`           | Plain-language verdicts and the aligned audit lines                                            |
| `src/tickets.ts`          | The tickets and how they map onto the release payload                                          |
| `scripts/restore.ts`      | The wiring: Docker, the witness processes, the publisher, the snapshot                         |
| `scripts/tmux-restore.sh` | The recording layout                                                                           |

The unit tests cover `src/` with fakes and the real auditor. `scripts/` is wiring that only runs against the stack, like `infra/scripts/`, so it sits outside the coverage folder; it is type-checked and linted with the rest.
