# Architecture

How the pieces fit, what they agree on, and where the build differs from the [design doc](https://github.com/cse210-dangerously-skip-permissions/design-at-proto) and its [operational model](https://github.com/cse210-dangerously-skip-permissions/design-at-proto/blob/main/operational-model). Each package README has the details.

## The Idea

An AT repo holds signed _current_ state: its owner can edit or delete any record and sign the result. To keep a history, the publisher writes its events as a hash chain (each event names the CID of the one before it) and keeps a head record naming the latest event. A witness keeps the publisher-signed commit and MST proof for every head it sees. An auditor checks the publisher's current chain, then checks it against the witness's checkpoints, and returns `accept`, `conflict`, or `unknown`. The experiment measures what this setup on AT adds over the same setup on a signed HTTP server.

## Components

```mermaid
flowchart LR
  pub[Publisher<br/>services/publisher] -- applyWrites + swapCommit --> pds[(PDS<br/>infra/)]
  plc[(PLC directory<br/>infra/)] -. DID document, signing key .-> wit & con
  pds -- firehose: subscribeRepos --> wit[Witness<br/>services/witness]
  pds -- firehose + getRepo snapshot --> con[Consumer<br/>services/consumer]
  wit --> wdb[(witness.db)]
  wit -- GET /checkpoints --> con
  con --> cdb[(consumer.db<br/>view, checkpoint, verdicts)]
  con -. uses .-> rec[packages/recovery]
  con -. uses .-> aud[packages/auditor]
```

| Component            | Does                                                                                                                                                     | Runs as                                                         |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `infra/`             | One PDS and one PLC directory in Docker, seed accounts, `.env.local`                                                                                     | `npm run stack:up`                                              |
| `services/publisher` | Writes the next event and moves the head in one commit; also corrections, withdrawals, and tamper tools                                                  | `npm run publish-events`, `npx trustlab publish`                |
| `services/witness`   | Turns every head write from an allowed DID into a `WitnessCheckpoint`, checks it, stores it append-only, serves it read-only over HTTP on port 2590      | `npm run witness`, or the Compose service `stack:up` starts     |
| `services/consumer`  | Follows the verified firehose for allowed DIDs, keeps a SQLite view and checkpoint, rebuilds from a snapshot on a fresh start, audits after every commit | `npm run consume`, or the Compose service; `npx trustlab audit` |
| `packages/recovery`  | Fetches and verifies a `getRepo` snapshot, plans the rebuild, joins the rebuild to the live feed                                                         | Library                                                         |
| `packages/auditor`   | `validateChain`, `compareWithWitness`, `verifyCheckpoint`: the verdict rules                                                                             | Library                                                         |
| `packages/contracts` | Types, record keys, runtime validators, `loadLocalEnv`; the only code the others share                                                                   | Library                                                         |
| `tools/harness`      | Scenario runner, the S0 signed HTTP baseline server, results files                                                                                       | `npm run harness`, `npm run gate`, `npx trustlab demo`          |
| `tools/cli`          | `trustlab`: one front door for the commands above                                                                                                        | `npx trustlab --help`                                           |

Services never import each other. They talk through AT (the PDS, the firehose, the PLC) or the witness's HTTP API, and share only `@trustlab/contracts`.

## What happens, in order

1. **Publish.** `publishEvent` reads the head, builds event `n` with `prevEventCid` = the CID of event `n-1`, computes its CID locally, and writes the event and the new head in one `applyWrites` call guarded by `swapCommit`. On `InvalidSwap` it re-reads and retries. On a lost response it re-reads the head before trying again, so it never publishes twice.
2. **Witness.** The witness reads raw `subscribeRepos` frames. For each head write it trims the proof to the signed commit, the MST path, and the head record, checks it against the key in the publisher's DID document, and stores it. It never replaces a checkpoint: a lower seq or a second CID at one seq is stored too, as rollback evidence.
3. **Consume.** The consumer verifies each commit (`@atproto/sync`), drops DIDs not on its allowlist, validates our records with the `parse*` functions, and writes events, cursor, and repo rev in one SQLite transaction. Updates and deletes of event records are kept as append-only flags.
4. **Recover.** With no checkpoint (or `--fresh`), the consumer holds live commits, rebuilds from a verified `getRepo` snapshot, checks the snapshot overlaps the feed, drains the held commits through `drainBuffer`, then goes live. With a checkpoint it resumes the firehose from its cursor. Gaps are reported, not filled.
5. **Audit.** For each stream, the auditor applies ADR-003's rules in order. Checkpoints are checked against the publisher's DID-document key, never the key the witness stored. A verdict older than `FRESHNESS_MS` (30 s by default) is reported as `unknown` (`stale`).

| Rule (first match wins)                                         | Verdict    | Reason                                |
| --------------------------------------------------------------- | ---------- | ------------------------------------- |
| The PDS can't be read                                           | `unknown`  | `pds-unreachable`                     |
| The chain alone is broken                                       | `conflict` | `broken-link` and others from ADR-004 |
| The witness can't be read                                       | `unknown`  | `witness-unreachable`                 |
| A verified checkpoint is above the head, or has a different CID | `conflict` | `truncated`, `rewritten`              |
| A checkpoint fails verification                                 | `unknown`  | `bad-evidence`                        |
| Otherwise                                                       | `accept`   | `extends-witness`, or `no-witness`    |

## Contracts

These are the parts more than one team depends on. Changing any of them needs an issue and a review from every team that uses it ([AGENTS.md](../AGENTS.md)).

| Contract             | Where                                                                     | Summary                                                                                                                                                                                            |
| -------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dev.trustlab.event` | [lexicons/](../lexicons/README.md), [ADR-004](adr/0004-event-contract.md) | Record key `<stream>-<12-digit seq>`. Fields `stream`, `seq`, `prevEventCid` (after seq 1), `kind` (`release`, `correct`, `withdraw`), `refSeq`, `payload`, `createdAt`. Never edited once written |
| `dev.trustlab.head`  | same                                                                      | Record key `head-<stream>`. The latest `seq` and `eventCid`, written in the same commit as its event                                                                                               |
| Types and validators | [packages/contracts](../packages/contracts/README.md)                     | `EventRecord`, `HeadRecord`, `StoredEvent`, `Verdict`, `WitnessCheckpoint`, ...; `parse*` checks anything read off the network                                                                     |
| Witness API          | [services/witness](../services/witness/README.md#api)                     | `GET /checkpoints?did=…&stream=…` returns a `CheckpointsResponse`, newest first. Read-only, no auth: anyone can verify a checkpoint offline                                                        |
| Verdicts             | [ADR-003](adr/0003-threat-model.md)                                       | `accept`, `conflict`, `unknown`, each with a reason and evidence                                                                                                                                   |
| `.env.local`         | [infra/](../infra/README.md#seed-accounts-and-envlocal)                   | `PDS_URL`, `PLC_URL`, `PUBLISHER_*`, `WITNESS_*`, read with `loadLocalEnv()`                                                                                                                       |

## The four setups

The experiment (ADR-007) runs the same workload, tampers, witness, and auditor in four setups. Only how the consumer finds and trusts the publisher differs.

|                                                                                    | No witness | Witness |
| ---------------------------------------------------------------------------------- | ---------- | ------- |
| Signed HTTP server (`tools/harness/src/baseline/`), URL and key configured by hand | S0         | S1      |
| AT: PDS repo, key from the DID document                                            | A0         | A1      |

The harness reads each through a `StreamSource` (`atSource` or `baselineSource`), so `compareWithWitness` never knows which setup it is auditing. [docs/results.md](results.md) has the measured results.

## Where the build differs from the design

The design doc dates from 2026-11-06. The build departs from it in these places.

| Design says                                                                    | Build does                                                                                                                                                                                                                                           | Why / where decided                                                                                                               |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Headline demo: replace event 2 in place, auditor reports `conflict`            | That case is caught by the chain alone, in every setup, so it shows nothing a witness adds. The witness cases are a re-linked suffix rewrite and a truncation (`suffix-rewrite`, `truncation` scenarios). The in-place edit stays as `interior-edit` | [ADR-003](adr/0003-threat-model.md)                                                                                               |
| The witness keeps a signed witness receipt                                     | WIT-6 publishes a receipt record to the witness's own AT repo for every newly stored checkpoint. Its commit is checked against the witness DID; the publisher checkpoint remains the evidence of the publisher's head                                | [services/witness](../services/witness/README.md#receipts) and [packages/auditor](../packages/auditor/README.md#witness-receipts) |
| The witness checks a new head extends the last one before replacing a proof    | The store is append-only and never replaces anything. Every head is kept, and the auditor checks all of them, so a rollback stays visible without a continuity check. Cursor and gap tracking in the witness (#78) is not built                      | [services/witness](../services/witness/README.md#store)                                                                           |
| Local AT fixture, for example `@atproto/dev-env`                               | Docker Compose: the PDS image and the PLC server, both pinned, with Postgres for the PLC. `dev-env`'s in-memory PLC loses identities on restart                                                                                                      | [ADR-005](adr/0005-local-environment.md)                                                                                          |
| `trustlab demo --scenario rollback` prints the PUBLISH / WITNESS / AUDIT story | `trustlab demo --scenario <name>` resets the stack and runs a harness scenario, one line per run. `trustlab consume` and `trustlab witness` are not implemented; use `npm run consume` and `npm run witness`, or the Compose services                | [tools/cli](../tools/cli/README.md)                                                                                               |
| Freshness (`verified_as_of`) is stretch                                        | Built: a verdict whose last verified PDS observation is older than 30 s is reported as `unknown` (`stale`)                                                                                                                                           | [services/consumer](../services/consumer/README.md#freshness)                                                                     |
| Historical key rotation needs key history or an unresolved result              | Unresolved: checkpoints from before a rotation verify as `bad-evidence`, so the verdict is `unknown`. No PLC audit-log check                                                                                                                         | [docs/limitations.md](limitations.md)                                                                                             |
| AT-specific P0: measure DID-only onboarding                                    | Not automated. The results run does not count onboarding steps; they are described by hand in the write-up (#98)                                                                                                                                     | [docs/results.md](results.md#not-measured)                                                                                        |
| Stretch: dashboard (React + Vite), multi-PDS / relay, live-network smoke test  | Not built. One PDS and no relay, so nothing here tests federation. The hosted smoke test is pending (#74)                                                                                                                                            | [ADR-005](adr/0005-local-environment.md)                                                                                          |
