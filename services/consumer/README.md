# @trustlab/consumer

Verified firehose subscription, DID allowlist, view, and checkpoint.

- **Team:** Pipeline
- **System:** Consumer (CNS)

## Run

`npm run consume` follows the firehose and saves into `consumer.db`, resuming from its checkpoint after a restart. `npm run consume -- --fresh` uses an empty in-memory database instead: no memory of earlier history, as the experiments require, and no file touched. `--db <path>` picks another file. `--pds <url>` replaces `PDS_URL` from `.env.local`, such as the fault proxy from `npm run fault` ([infra/README.md](../../infra/README.md#cutting-a-service-off-from-the-pds)). Stop with Ctrl+C.

## Restart

`startConsumer` (`src/restart.ts`) is what `consume` runs, so a restart catches up on its own:

- No checkpoint (first run, or `--fresh`): rebuild the view from a verified `getRepo` snapshot (`@trustlab/recovery`), then follow the firehose from now.
- A checkpoint: resume the firehose from its cursor, which replays what was missed.
- The PDS rejects the cursor as in the future (`FutureCursor`, such as after `stack:reset`): `resetCursor()`, rebuild from a snapshot, and the library reconnects from now.

Events published between a snapshot and the firehose start can be missed; #71 closes that window. A cursor older than the PDS keeps is not caught, because `@atproto/sync` drops the `OutdatedCursor` #info frame.

## Freshness

`freshVerdict(stored, verifiedAsOf, now, maxAgeMs)` (`src/freshness.ts`) decides what verdict to report. If the last successful check against the PDS is older than `FRESHNESS_MS` (default 30 seconds, read with `freshnessMs`), or there never was one, the answer is `unknown` with reason `stale`, whatever the stored verdict was. Each verdict stores the last verified PDS observation separately from the time of the audit. A check is a verified commit from the firehose or a verified snapshot, so a stream with no new commits also goes stale: no fresh evidence means `unknown`. `trustlab audit` applies the rule and prints the time as `verified`; `e2e/pds-unreachable.spec.ts` (story #24) cuts the consumer off with the fault proxy and sees `unknown`.

## Auditing

The consumer audits every known stream on startup. After each applied commit it audits the committing DID’s streams. The audit uses the current verified heads, event updates and deletions while retaining original events in the view. A signed event or head that fails validation at a known stream key yields a conflict until that record is replaced or deleted. SQLite keeps the latest verdict, reason, evidence and check time for each DID and stream. Run `npx trustlab audit [--db <path>]` to print them.

By default only the chain is checked (A0). Set `WITNESS_URL` to the witness HTTP service's base URL for A1, such as `http://127.0.0.1:2590` from `npm run witness` ([services/witness](../witness/README.md#run)). Checkpoints from `GET /checkpoints?did=…&stream=…` must validate against the contracts and the publisher's DID signing key.

## Allowlist

`makeAllowlist(dids)` (`src/allowlist.ts`) returns an `Allowlist`: `allow(did)` says whether to process data from that repo, and `dropped()` counts the calls that returned false. DIDs match exactly, and an empty list allows nothing. `allowlistFromEnv(env)` allows only `PUBLISHER_DID` from `.env.local`.

Call `allow` with a commit's repo DID before parsing or storing anything from it. The file imports only `@trustlab/contracts`, so it stays free of consumer internals.

## Store

`ConsumerStore` (`src/store.ts`) keeps the event view and the checkpoint in one SQLite database, using Node's built-in `node:sqlite`. `applyCommit` writes a commit's events, the feed cursor, and the repo rev in one transaction, so a crash leaves the view and checkpoint at the same commit.

`replaceRepo(did, rev, events)` writes a rebuild from a snapshot (`planRebuild` in `@trustlab/recovery`, #44): in one transaction it deletes the DID's events, stores the new ones, and sets the DID's rev. The view then matches what the publisher serves now. The feed cursor and other DIDs stay as they are. It writes nothing if an event belongs to another DID, a seq is not a positive integer, two events share a stream and seq, or the rev is older than the stored one.

`StoredEvent` and `ConsumerCheckpoint` come from `@trustlab/contracts`.

## Flags

An event record is never changed once published (ADR-004), so every change the firehose shows is kept as evidence (#67). `audit_changes` holds each record's _current_ version for the auditor and is cleared by `replaceRepo`; `flags` is the append-only history next to it. Read it with `getFlags(did)`, oldest commit first.

`applyCommit` writes one flag per change, in the commit's own transaction, before the change replaces the record's current version:

- every **update** and **delete** of an event record, including an update whose new record breaks the contract;
- a **create** at a seq that was published before, such as a re-create after a delete, also when a snapshot rebuild came in between (an earlier flag for the seq shows it was published). A malformed create at a new seq changes nothing and is not flagged.

An `EventFlag` holds `did`, `rkey`, `stream`, `seq`, `op` (`create`, `update`, or `delete`), `oldCid`, `newCid` (`null` for a delete), and the commit's `rev` and `cursor`. `oldCid` is the record's CID just before the change: its previous change if there was one (`null` after a delete), else the original event, else `null`. Repeated edits therefore form a chain: `A → B`, then `B → C`.

Flags are never rewritten or deleted, `replaceRepo` included. A replayed commit is skipped before any flag is written, and a failed commit rolls its flags back with everything else. Head records are not flagged. The original event in `events` is never overwritten.

Known limits: an update to an event this consumer never stored is flagged with `oldCid` `null`. After a rebuild that dropped a deleted event, a re-create is stored in `events` as that seq's event; its flags still show the delete and the re-create. A snapshot rebuild that already holds an edited CID sees no change, so nothing is flagged for it (#45).

AI agents: read [AGENTS.md](../../AGENTS.md) first.
