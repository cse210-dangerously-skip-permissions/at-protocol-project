# @trustlab/harness

Experiment harness: runs named scenarios and writes results.

- **Team:** Trust
- **System:** Auditor & Test Harness (AUD)

`spikes/` holds one-off scripts that answer a question against the local stack; [spikes/README.md](spikes/README.md) lists them and their findings.

AI agents: read [AGENTS.md](../../AGENTS.md) first.

## Running a scenario

From the repo root with Docker Compose running:

```sh
npm run harness -- --scenario smoke --runs 2
```

Each repetition deletes the local stack's data volumes, starts the stack, and seeds its accounts. Smoke publishes one deterministic event and records the event count. Its `timingsMs.publish` measures the whole `runPublish` call, including login, the head read, and the write. Scenarios that need to exclude login time can pass an existing session to `runPublish`. Only scenarios that audit a stream return a verdict.

`--runs` defaults to 1 and `--config` to `A0`. Both `--scenario` and `--config` take a comma-separated list, and `--scenario all` runs the scenario suite below. The runner passes the selected configuration (`A0`, `A1`, `S0`, or `S1`) and one-based run number to the scenario. Each command prints a table of expected against actual verdicts and exits 1 if any run's verdict or reason differs from its prediction. To add a scenario, implement `Scenario` and add it to the list in `src/runner.ts`. A scenario with `expected` is compared with it; one with `unavailable` is skipped, before the stack is reset, in any configuration where that returns a reason.

Each completed run appends a row to the JSON array in `results/<UTC start date>/<scenario>.json`. Each row includes a unique `runId`. The harness sets `RUN_ID` for each repetition so publisher, consumer, and witness logs can be matched to that row. Run numbers restart at 1 for each invocation. A failed step stops the command with a nonzero exit code and keeps previously completed rows. The runner uses `results/.running` to prevent overlapping resets. If a process is forcibly terminated, remove this empty directory after confirming the runner has stopped.

## Week-1 gate

Run `npm run gate` from the repository root with Docker Compose available. Each of the three runs resets the selected Compose project's volumes and seeds fresh accounts. The gate shares the harness lock and writes its failure count per run to `results/<UTC date>/week-1-gate.json`.

Each run prints four numbered PASS/FAIL lines: publish two events, verify fresh publishes through the live firehose, compare the restarted consumer's view with the publisher's reference (#52), and run the original and all tampered fixtures (#51). A failed check leaves the remaining checks running and makes the command exit nonzero. A stack setup failure stops the command immediately.

## Crash recovery

```sh
npm run harness -- --scenario crash-recovery --runs 3
```

`src/scenarios/crash-recovery.ts` (#52, story #19) runs `services/consumer/src/main.ts` as its own process on a temporary database file. It waits 1 s for the consumer's feed to open, starts publishing 10 events, and kills the consumer with SIGKILL as soon as its view holds one of them, so the kill always lands mid-stream: the consumer has a checkpoint and more commits are on their way. If the consumer exited by itself instead of by the SIGKILL, the run stops. It then publishes 10 more, restarts the consumer on the same file with no wait (it resumes from its cursor), and polls the view every 5 ms for up to 15 s until it has caught up. Then it compares the view's seq and CID pairs with what `runPublish` returned. SIGKILL skips the clean shutdown, so only the per-commit transaction keeps the view and checkpoint in step. A consumer that stores nothing within 15 s stops the run. A run reports `missing` and `extra` (both must be 0, or the table says `mismatch`), `atKill` (events in the view right after the kill), and `timingsMs.restart`. There is no duplicate count: the view's key is `(did, stream, seq)`, so it can't hold an event twice, and the store skips a replayed commit by its cursor, so a commit applied twice would leave nothing in the view to count. It has no verdict and does not use the witness, so `--config` changes nothing. `runCrashRecovery(env, { stream, seed })` runs the same steps on any stream; `e2e/consumer-recovery.spec.ts` uses it with a fresh one.

## Recovery measurements

```sh
npm run harness -- --scenario recovery-100,recovery-2000
```

`src/scenarios/recovery-measurements.ts` (#94) measures how long a consumer takes to recover at two workload sizes, 100 and 2,000 events. A crash leaves a consumer in one of two states, and one run takes ten samples of each:

- **The database is gone** (`recovery`). The run publishes the workload once, then ten times over gives a fresh in-memory view to `rebuildFromSnapshot`: fetch the repo, verify it, and write the view. This is the rebuild time ADR-007 predicts.
- **The database survived** (`restart`). Ten times over, on a fresh stream each, it runs the crash-recovery steps with half the events before the SIGKILL and half while the consumer is down, so the restart replays half the workload from its cursor. The time includes starting the consumer process.

Every sample should meet a repo of the same size: a snapshot is the whole repo, and the consumer audits every stream of a repo on each commit, so events left by one sample would slow the next. The rebuilds are therefore taken first, while the repo holds exactly the workload, and after them, and after each restart sample, that sample's stream is cut back to one event (`clearStream`).

A row has `recoveryP50`, `recoveryP95`, `restartP50`, and `restartP95` in `timingsMs` (the 95th percentile is by nearest rank, so with ten samples it is the slowest), and `events`, `samples`, `missing`, and `extra` in `counts`. `missing` and `extra` add up every recovered view against what was published, and both must be 0 or the table says `mismatch`. There is no duplicate count, for the reason `ViewDiff` gives. The 2,000-event run publishes about 22,000 events and takes around seven minutes. Both run in A0 or A1 only.

## Checkpoint cost measurements

```sh
npm run harness -- --scenario checkpoint-cost-100,checkpoint-cost-2000 --config A1
```

`src/scenarios/checkpoint-cost.ts` (#95, WIT-8) compares witness proofs at two repo sizes: 100 and 2,000 event records. The witness captures every event head, then the audit verifies each checkpoint offline. The existing metrics record decoded proof bytes and verifier time; divide `proofBytesTotal` and `verification` by `checkpoints` in each result row to get the per-checkpoint measurements. The experiment runs in A1 only because it measures AT repo proofs, whose size can grow with MST depth.

## Scenario suite

```sh
npm run harness -- --scenario all --config A0,A1
```

`src/scenarios/` has one file per row of ADR-007's predicted verdicts (#81). Each publishes the same seeded workload (stream `releases`, seed 1, five events), breaks it or not, and then audits it as a fresh consumer: an empty in-memory `ConsumerStore` rebuilt from a verified `getRepo` snapshot, checked with `compareWithWitness`. The steps are the same in every configuration. In A1 a witness runs in the harness process and the audit gets its checkpoints, checked against the key in the publisher's DID document (ADR-003 rule 3). In A0 no witness is started and none is asked.

| Scenario                 | Steps                                                                     | A0                            | A1                            |
| ------------------------ | ------------------------------------------------------------------------- | ----------------------------- | ----------------------------- |
| `interior-edit`          | Publish 5, `tamper edit` seq 3                                            | `conflict` (`broken-link`)    | `conflict` (`broken-link`)    |
| `suffix-rewrite`         | Publish 5, `tamper rewrite` from 3                                        | `accept` (`no-witness`)       | `conflict` (`rewritten`)      |
| `truncation`             | Publish 5, `tamper truncate` to 3                                         | `accept` (`no-witness`)       | `conflict` (`truncated`)      |
| `rewrite-before-witness` | Publish 5, `tamper rewrite` from 3, then start the witness and publish 1  | `accept` (`no-witness`)       | `accept` (`extends-witness`)  |
| `signed-withdrawal`      | Publish 5, withdraw seq 2                                                 | `accept` (`no-witness`)       | `accept` (`extends-witness`)  |
| `pds-unreachable`        | Publish 5, then `fault block consumer`; the audit reads through the proxy | `unknown` (`pds-unreachable`) | `unknown` (`pds-unreachable`) |

Except in `rewrite-before-witness`, the witness starts before the first publish. After each write that moves the head, the run waits until the witness has stored that head, so every run of a cell audits the same checkpoints. In `rewrite-before-witness`, the PDS can still send the witness commits from just before it connected, including the rewrite itself, so the audit uses only checkpoints after the rewrite's repo rev. Every run then audits the same single checkpoint, at seq 6. `pds-unreachable` starts the fault proxy (#56) on its fixed consumer ports, so nothing else may hold 2584 and 2585 while it runs, and it is skipped with a message if `infra/scripts/fault.mjs` is missing.

Each scenario also has ADR-007's S0 and S1 predictions, and `src/scenarios/scenarios.test.ts` checks all four columns against the ADR. In S0 and S1 (`src/scenarios/baseline-lab.ts`) each run takes the same steps on a fresh in-memory signed HTTP server instead of the PDS: the same workload, tampers, and withdrawal, giving the same CIDs. The audit reads the stream through `baselineSource` with the server's URL and public key (#84) and checks each checkpoint against that key. In S1 the witness (#85) is polled after each write that moves the head, one per published event, and the run checks it stored that head. The AT witness sees every commit on the firehose, so both audit one checkpoint per head. Like the AT witness, it starts at the live tail: a head the server already held when it started is left out of the audit. In `pds-unreachable`, S0 stops the server rather than starting the fault proxy. S0 and S1 need no Docker, but the runner still resets the stack before each run, so every cell starts the same way. `src/scenarios/baseline-lab.test.ts` runs the whole suite in S0 and S1.

The rows record `recovery` (on AT, the snapshot fetch and rebuild; on S0, reading the events and the signed head and checking the signature) and the `verifyCheckpoints` keys from `src/metrics.ts`.

## Publish during rebuild

```sh
npm run harness -- --scenario publish-during-rebuild
```

`src/scenarios/publish-during-rebuild.ts` checks the consumer's cutover from a rebuild to the live feed (#71, #72). It is not part of `--scenario all`: it audits nothing and has no predicted verdict. Like `crash-recovery` it declares `expectedCounts`, so the table compares its counts and a difference is a `mismatch` with exit 1.

A run needs ten rounds that count, each on its own stream. A publisher writes the seeded workload without pausing. Once a few events exist, a fresh consumer is started partway through a write, at a random point of it (an empty in-memory view, so it rebuilds from a snapshot), and the publisher keeps going until a few more are written after the consumer is live. Then the consumer's view is compared with what was published:

- `missing`: a published event the view lacks, or holds under another CID.
- `extra`: an event in the view that was never published.
- `duplicates`: an event applied on top of a copy the consumer already had. The view is keyed by seq, so it cannot show an event twice. This counts an event that a commit carried although the last snapshot already held it, and one that two applied commits carried.

The row totals these over every round, and all three must be 0. A round where one is not is also printed on stderr with its own counts, and the rounds after it still run.

**A round counts only if a write finished while the consumer was starting** (`duringCutover` above zero). A start can fit between two writes, and such a round would pass without meeting the race, so it is checked but another is run in its place, up to thirty in all. `rounds` must be 10, so a run where fewer counted is a `mismatch`. The command stops with an error, and no row, if the publisher stalls on either side of the start, if its last write does not finish, or if the consumer is not live within 20 seconds, in which case the start is aborted.

A row records `rounds`, `skippedRounds`, `published`, `duringCutover`, `missing`, `extra`, and `duplicates`, plus `cutoverMedian` and `cutoverMax` for the rounds that counted: how long a consumer took from start to live. It runs in A0 or A1 only.

## Baseline server (S0)

`src/baseline/` is the signed HTTP server the AT setup is compared against (#83). It stores the same event records with the same seq and `prevEventCid` rules as the AT publisher (ADR-004), and computes each CID with the publisher's `recordCid`, so the same seeded workload gives the same CIDs on both. What differs is the proof: the server signs each head with a secp256k1 key, where on AT the PDS signs the repo commit. ADR-007 says what counts as equivalent.

```ts
const server = await startBaselineServer({ publisherToken });
const publisher = baselineClient(server.url, publisherToken);
await publishWorkload(publisher, { stream: "releases", count: 5, seed: 1 });

const reader = baselineClient(server.url);
const signed = await reader.head("releases");
await verifyHead(server.publicKey, signed); // true
```

| Route                                 | Does                                                              |
| ------------------------------------- | ----------------------------------------------------------------- |
| `GET /streams/:stream/events`         | `{ events: [{ seq, cid, record }] }` in seq order                 |
| `GET /streams/:stream/head`           | `{ head: { stream, seq, eventCid }, sig }`; 404 before any event  |
| `POST /streams/:stream/events`        | Append `{ kind, payload, createdAt, refSeq? }`                    |
| `PUT /streams/:stream/events/:seq`    | Tamper: `{ "mode": "edit" }` (default) or `{ "mode": "rewrite" }` |
| `DELETE /streams/:stream/events/:seq` | Tamper: delete that event and every later one                     |

- **Bootstrap.** A consumer is given the URL and `server.publicKey` (a `did:key`). The key is not served over HTTP: configuring it by hand is the step the DID-based AT setup replaces.
- **Signature.** `sig` is the base64 secp256k1 signature over `headBytes(head)`: the UTF-8 JSON of `stream`, `seq`, `eventCid` in that order. `verifyHead(publicKey, signed)` checks it. The format and the check live in `@trustlab/contracts` and `@trustlab/auditor` (`verifySignedHead`), so the witness reads the same heads for S1 (#85).
- **Publisher only.** `POST`, `PUT`, and `DELETE` need `Authorization: Bearer <publisherToken>`. Reads need nothing. The server refuses to start with an empty token.
- **Tampers mirror #65.** `edit` changes one payload and leaves the head alone. `rewrite` changes every event from `:seq` to the head, relinks them, and re-signs the head. `DELETE` on seq N is `tamper truncate --to N-1`: the head is re-signed at N-1. The payload change is the publisher's `withChangedPayload`, so a tampered event has the same CID on S0 as on AT. A rewrite or truncate that touches more than `MAX_TAMPER_WRITES` (200) records, the head included, is refused with 400, because AT could not make it in one commit.
- **One change at a time.** Writes are queued and each is one SQLite transaction, like one AT commit, so appends never reuse a seq and a reader never sees a tamper halfway. `close()` waits for queued writes and can be called twice.

Storage is `node:sqlite` (`dbPath`, default in memory). `tests/integration/baseline.test.ts` runs the same workload and tampers on the PDS and on S0 and compares the CIDs.

## Sources

A fresh consumer reads a stream through a `StreamSource` (`src/source.ts`, #84), and `auditStream(source, stream, witness?)` runs `compareWithWitness` on what it read. The audit logic never sees which setup the events came from, so the same rules run in all four cells of ADR-007.

```ts
const verdictA0 = await auditStream(atSource(env), "releases");
const verdictS0 = await auditStream(
  baselineSource({ url: server.url, publicKey: server.publicKey }),
  "releases",
);
// A1 and S1 pass the witness's checkpoints and a verifier.
const verdictA1 = await auditStream(atSource(env), "releases", {
  checkpoints,
  verify: pinnedVerifier(didDocKey),
});
```

|                      | `atSource(env)` (A0, A1)                             | `baselineSource({ url, publicKey })` (S0, S1)                 |
| -------------------- | ---------------------------------------------------- | ------------------------------------------------------------- |
| Reads                | A `getRepo` snapshot, planned into events (#43, #44) | `GET .../events` and `GET .../head`                           |
| Checks the publisher | Commit signature against the DID document's key      | Head signature against the configured key                     |
| `did` on each event  | The publisher's DID                                  | The public key, the only name S0 has for the publisher        |
| `"unreachable"`      | The snapshot fails with `pds-unreachable`            | A failed connection, or an error status other than a head 404 |
| Throws               | The repo doesn't verify, or the PLC can't be read    | The head isn't signed by the key, or an answer is malformed   |

S0 serves the events and the head in separate requests, so `baselineSource` reads the events again after the head and retries, up to three times, if they changed. One read never mixes two states of a stream, just as one AT commit can't.

Without `witness`, no witness is queried, as ADR-007 requires for A0 and S0. `tests/integration/source.test.ts` runs the same workload and tamper on the PDS and on S0 and checks that both give ADR-007's verdict for each scenario.
