# @trustlab/demo

Demos that run the backbone end to end against the local stack, for the final presentation: an accident (a backup restore, scripted or in a browser shop) and an attack (a swapped package build).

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
- **The demo audits with a fresh consumer, not the long-running one.** Since #208 the long-running consumer reports a restore as a rollback (#199), but its verdict goes `unknown` (`stale`) after 30 seconds, so the demo does not use it.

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

## Ticket shop demo

```sh
npm run demo:shop                    # then open http://localhost:8792/shop
```

The restore story in the browser. The run resets the local stack, starts the same three watchers, sells seats A1–A8, and takes the "nightly backup". Then:

1. **Buyer 1 buys a seat** (say A12) in the shop. That really publishes the ticket; the browser's wallet keeps the buyer's own copy of the signed record. The wallet shows it as valid, with the watchers that hold a snapshot of it.
2. **At the `ops>` prompt in the terminal, type `restore`.** The PDS really stops, its volume is replaced with the backup, and it starts again. Meanwhile the shop says it is offline. When it comes back, A12 is free: the shop's source of truth was rolled back.
3. **Buyer 2 buys A12** in a private window (another browser profile is another phone). That reuses the lost ticket number.
4. **Buyer 1's wallet** now says the ticket was issued first and lost by the organizer: the watchers hold a signed fingerprint of it, and the buyer's copy matches. **Buyer 2's wallet** says it was issued second.
5. **Show both at the door** (`/door`): staff see which ticket came first.
6. **Optional ending: `careful on`.** The shop audits itself before every sale, so after a restore it pauses sales instead of reselling (ADR-003's 2026-12-05 amendment: a publisher can audit itself).

Other commands: `backup` (a new backup), `audit` (print the watchers' verdicts), `quit`.

### For recording

- **`/both?a=Riley&b=Jordan`** shows both buyers' wallets side by side, with every watcher's verdict under them. Each buyer buys at `/shop?as=Riley` and `/shop?as=Jordan`: `?as=` keeps a separate wallet per name, so one browser can play both. Each wallet still holds only its own copy. Without `?as=`, one browser profile is one buyer, as above.
- **`/watchers`** shows what each watcher says about the ticket record now. It is the `audit` command as a page, and it refreshes by itself: every watcher goes from accept to conflict when the record is restored.
- **`GET /api/audit`** returns the same as JSON: each watcher's name, snapshot count, verdict, reason, and plain sentence, and the combined verdict. While the organizer is offline it returns `online: false`.
- **The `GET /api/*` routes allow requests from other origins** (`/api/state`, `/api/audit`, `/api/door`), so a visual built outside this repo can show live data. The routes that change the shop do not.

### How a ticket is checked

The wallet and the door use `checkTicket` (`src/shop.ts`) with only the holder's copy, the watchers, and the organizer's current record, never the shop's database. Each card lists the watchers that hold a signed snapshot of that exact ticket and, for a ticket issued second, the watchers that hold the different ticket with the same number from before. The copy must match its own fingerprint (its record's CID is recomputed), and a watcher counts only for snapshots that verify against the key in the organizer's DID document.

| Result        | When                                                                                      |
| ------------- | ----------------------------------------------------------------------------------------- |
| Valid         | The record still has the ticket                                                           |
| Issued first  | The record lost or replaced it, and a watcher holds a snapshot of exactly this ticket     |
| Issued second | The record has it, but a watcher holds a different ticket at the same number from earlier |
| No proof      | The record lost it, and no watcher saw it                                                 |
| Can't verify  | The organizer is unreachable                                                              |
| Forged        | The copy doesn't match its own fingerprint                                                |

The checks run in the demo server's process for convenience; they use nothing the shop controls. The pages are plain HTML and JavaScript in `shop/`, with no build step. The checkout takes no payment, and the price, the show time, and the seat map are mock. The small picture on each ticket is drawn from its fingerprint (the record's CID) and nothing else, so two tickets for one seat look different.

## Code

| Path                      | What                                                                                           |
| ------------------------- | ---------------------------------------------------------------------------------------------- |
| `src/watchers.ts`         | `askWatcher` and `auditWithWatchers`: one verdict per watcher and a combined one               |
| `src/restore.ts`          | `runRestoreDemo`: the beats and the checks, with every side effect passed in as `RestoreSteps` |
| `src/report.ts`           | Plain-language verdicts and the aligned audit lines                                            |
| `src/tickets.ts`          | The tickets and how they map onto the release payload                                          |
| `src/install.ts`          | `runInstall`: the installer's checks, with every side effect passed in as `InstallDeps`        |
| `src/shop.ts`             | `checkTicket` and `soldSeats`: the wallet's and the door's checks, and which seats are sold    |
| `scripts/shop.ts`         | The shop demo's server: the API, the pages, and the `ops>` prompt                              |
| `scripts/demo-stack.ts`   | The stack as the restore and shop demos drive it: watchers, PDS backup and restore, audits     |
| `shop/`                   | The shop, wallet, door, watchers, and side-by-side pages                                       |
| `src/release.ts`          | Finding a release, and whether it was withdrawn, in a maintainer's stream                      |
| `scripts/restore.ts`      | The restore demo's wiring: Docker, the witness processes, the publisher, the snapshot          |
| `scripts/tmux-restore.sh` | The restore demo's recording layout                                                            |
| `scripts/attack.ts`       | The attack demo's wiring: the image, the internal network, the containers, the swap            |
| `scripts/get.ts`          | The installer the victim containers run                                                        |
| `scripts/shared.ts`       | Helpers both demos use                                                                         |
| `attack/`                 | The image, the artifact store and attacker servers, and the two builds of `safe-merge`         |

The unit tests cover `src/` with fakes and the real auditor. `scripts/` is wiring that only runs against the stack, like `infra/scripts/`, so it sits outside the coverage folder; it is type-checked and linted with the rest.
