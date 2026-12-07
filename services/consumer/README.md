# @trustlab/consumer

Verified firehose subscription, DID allowlist, view, and checkpoint.

- **Team:** Pipeline
- **System:** Consumer (CNS)

## Run

`npm run consume` follows the firehose and saves into `consumer.db`, resuming from its checkpoint after a restart. `npm run consume -- --fresh` uses an empty in-memory database instead: no memory of earlier history, as the experiments require, and no file touched. `--db <path>` picks another file. `--pds <url>` replaces `PDS_URL` from `.env.local`, such as the fault proxy from `npm run fault` ([infra/README.md](../../infra/README.md#cutting-a-service-off-from-the-pds)). Stop with Ctrl+C.

## Restart

`startConsumer` (`src/restart.ts`) is what `consume` runs, so a restart catches up on its own:

- No checkpoint (first run, or `--fresh`): cut over from a snapshot to the live feed, as below.
- A checkpoint: resume the firehose from its cursor, which replays what was missed.
- The PDS rejects the cursor as in the future (`FutureCursor`, such as after `stack:reset` or a restore from a backup): `resetCursor()`, then the same cutover. If the repo itself went backwards, see "Rollback" below.

A cursor older than the PDS keeps is not caught, because `@atproto/sync` drops the `OutdatedCursor` #info frame.

### Cutover

A rebuild and the live feed are joined so that an event published while the consumer starts is neither missed nor applied twice (#71). `startFirehose` does it when given `rebuild`:

1. Hold every commit that arrives, instead of applying it. If the socket drops during the hold, the reconnect resumes after the last frame received, since the stored cursor does not move while nothing is applied.
2. Wait for the library to connect, then rebuild the view from a verified `getRepo` snapshot (`@trustlab/recovery`).
3. Check the snapshot overlaps the feed. The library does not say when its socket is open, so a snapshot could be taken before the feed is live, and a commit made in between would be lost. A held commit at or below the snapshot's rev proves the feed was already delivering. If commits are held but all are newer, another snapshot is taken. If none are held, `getLatestCommit` must agree the snapshot's rev is the newest, or another snapshot is taken. The wait before each further snapshot doubles, from 25 ms up to a second, because a feed can be slow to start (a cold connection, the first DID lookup). After eight snapshots it goes live anyway and logs a warning.
4. In one step of the commit queue, pass the held commits through `drainBuffer`, apply what it returns, and stop holding.
5. Audit the rebuilt repo, so verdicts do not wait for the next commit.

Once live, a commit at or below the last snapshot's rev is skipped and logged as `skipped`. A snapshot can be ahead of the feed, so commits it already contains may still arrive afterwards, and applying one would put an older delete or head over the rebuilt view.

`startConsumer` also takes `onRebuild`, called after each rebuild while the view is exactly the snapshot, and `signal`, which aborts a start that has not finished. The harness uses both (#72).

A rebuild that fails after `FutureCursor` is tried again, with a delay that doubles up to 30 seconds, while commits stay held. So a failed rebuild is never followed by a commit that sets the cursor and makes the next start skip the rebuild. A failed startup rebuild is different: it fails `startConsumer`.

One case is left: a repo with no commits during the cutover, whose socket is still not open after the snapshot and the `getLatestCommit` call have both returned. A commit in that sliver is missed until a later rebuild.

### Rollback

A consumer that keeps its view is its own witness for what it saw (ADR-003). So before a rebuild replaces the view, the snapshot is compared with what the view already stored (`findRollbacks` in `src/rollback.ts`). A stream the snapshot still holds every stored event of is extended by it, and is rebuilt as before. A stream it does not went backwards: the repo was restored from an older backup, truncated, or rewritten (#199). Then:

- That stream is kept exactly as stored: its events, changes, and head. It is the only record of what the publisher signed before, and once a stream has a recorded rollback no snapshot replaces it.
- The rollback is recorded with the stream's lowest contradicted seq: `truncated` when the repo's stream now ends before a stored event, `rewritten` when the repo has another event, or none, at a stored seq.
- The audit reports that stream as `conflict` with the recorded reason and, as evidence, the seq, the stored CID as `witnessedCid`, and the repo's CID as `currentCid` when it has one. No witness is needed, and later commits do not clear it.
- A later commit that reuses a stored seq with another CID is refused, as always, and anything past the stored view is applied.

What happens to the rest of the view depends on the snapshot's rev:

- Older than the stored rev (the repo was restored and not written to since): the snapshot holds nothing the view lacks, so the whole view is kept and the feed goes live from the tail without waiting or retrying.
- The stored rev or newer (the repo was written to after the restore, or the rollback was recorded on an earlier start): the cutover runs as usual and every stream without a recorded rollback is replaced from the snapshot. Those streams have to keep up. An event written to one of them while the consumer was away is only in the snapshot, and without it the next event on the feed would leave a hole that audits as a `gap` conflict on a stream that lost nothing.

A snapshot whose rev is older than the stored one, but which lost none of the stored events, also keeps the view and reports no conflict. A `FutureCursor` on its own is not a rollback either: it means the PDS's event sequence went backwards, which starts the cutover, and the comparison decides.

`trustlab audit` still applies the freshness rule below to a rollback verdict, so it reads `unknown` (`stale`) once `FRESHNESS_MS` passes with no commit from that publisher.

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
