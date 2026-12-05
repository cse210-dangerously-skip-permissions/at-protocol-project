# @trustlab/demo

Two demos that run the backbone end to end against the local stack, for the final presentation: an accident (a backup restore) and an attack (a swapped package build).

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

## Attack demo

```sh
npm run demo:attack                  # pauses for Enter between beats
npm run demo:attack -- --auto        # no pauses
```

A package maintainer's account is compromised, and the build of a release it already published is swapped for a malicious one. The run resets the local Docker stack first, builds the demo image, and removes its own containers and network at the end.

| Beat                            | What really happens                                                                                                                                                                                                                                                                              |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The maintainer publishes        | Three releases go into the `packages` stream; `safe-merge` 1.0.1 carries the sha256 of its real tarball, which the artifact store serves. The watcher stores each head.                                                                                                                          |
| Two fresh machines install      | Both install the real build. One is the plain installer, the other also asks the watcher.                                                                                                                                                                                                        |
| The account is compromised      | The artifact store gets a malicious tarball under the same name, and release #3 is rewritten with its checksum in one signed commit, links intact. The watcher stores the new head too.                                                                                                          |
| Two more fresh machines install | The plain installer verifies the signature and the checksum, both pass, and real `npm install` runs the malicious postinstall, which posts the machine's fake secrets to `evil.example`. The watched installer sees that the watcher holds a different signed #3 and refuses before downloading. |
| Meanwhile, on evil.example      | The attacker's container prints what it received: only the plain machine's secrets.                                                                                                                                                                                                              |

It checks six outcomes (both install before the swap, nothing stolen before it, the plain installer installs after it and its secrets arrive, the watched one refuses and nothing arrives from it) and exits 1 if any fails.

### What is real, and how it is contained

Every machine is a fresh container running the demo installer (`scripts/get.ts`): it rebuilds the maintainer's stream from a verified `getRepo` snapshot, checks the tarball against the signed checksum, and lets real `npm install --offline` run the package's scripts. The malicious build (`attack/packages/malicious`) reads the container's environment and its project's `.env`, and posts them over HTTP, as a real credential stealer would.

- **No internet.** The victims, the artifact store, and the attacker share an internal Docker network, which has no route out; the PDS, the PLC directory, and the witness are joined to it for the run. Before any machine runs, the demo checks that a container on it cannot reach the public npm registry, and stops if it can.
- **`evil.example` exists only on that network**, as a name for the attacker's container. The `.example` domain is reserved and resolves nowhere else.
- **The malicious build does nothing outside the sandbox.** It returns at once unless `DEMO_SANDBOX=1`, which only the victim containers set.
- **Hardened victims:** a read-only filesystem except a scratch `tmpfs`, all Linux capabilities dropped, `no-new-privileges`, the image's non-root user, and memory, CPU, and process limits. No host folder is mounted into them.
- **Only fake secrets**, each marked `demo` or `not_a_real` in its value. The victims never see `.env.local`; the installer reads the DID and URLs from variables the demo passes in.

### What to say honestly

- **The public npm registry refuses to overwrite a published version**, so this exact swap would not work on npmjs.com. npm gets that guarantee by being a trusted central registry; the witness gives it without trusting the registry, which matters for self-hosted registries, mirrors, git tags, and publishing on AT.
- **Watchers do not stop a brand-new malicious version.** A signed 1.0.2 extends what they saw, so it is accepted (ADR-003: a lie told from the start).
- **One watcher here.** The restore demo shows several; this one is about the plain and watched installers.

## Code

| Path                      | What                                                                                           |
| ------------------------- | ---------------------------------------------------------------------------------------------- |
| `src/watchers.ts`         | `askWatcher` and `auditWithWatchers`: one verdict per watcher and a combined one               |
| `src/restore.ts`          | `runRestoreDemo`: the beats and the checks, with every side effect passed in as `RestoreSteps` |
| `src/report.ts`           | Plain-language verdicts and the aligned audit lines                                            |
| `src/tickets.ts`          | The tickets and how they map onto the release payload                                          |
| `src/install.ts`          | `runInstall`: the installer's checks, with every side effect passed in as `InstallDeps`        |
| `src/release.ts`          | Finding a release, and whether it was withdrawn, in a maintainer's stream                      |
| `scripts/restore.ts`      | The restore demo's wiring: Docker, the witness processes, the publisher, the snapshot          |
| `scripts/tmux-restore.sh` | The restore demo's recording layout                                                            |
| `scripts/attack.ts`       | The attack demo's wiring: the image, the internal network, the containers, the swap            |
| `scripts/get.ts`          | The installer the victim containers run                                                        |
| `scripts/shared.ts`       | Helpers both demos use                                                                         |
| `attack/`                 | The image, the artifact store and attacker servers, and the two builds of `safe-merge`         |

The unit tests cover `src/` with fakes and the real auditor. `scripts/` is wiring that only runs against the stack, like `infra/scripts/`, so it sits outside the coverage folder; it is type-checked and linted with the rest.
