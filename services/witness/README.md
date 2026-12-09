# @trustlab/witness

Captures signed heads and proofs, and serves checkpoints.

- **Team:** Trust
- **System:** Witness (WIT)

## Run

`npm run witness` captures the heads of the publisher in `.env.local` into `witness.db` and serves them at `http://127.0.0.1:2590/checkpoints`. `--db <path>` picks another database file. Set `WITNESS_PORT` for another port. Stop with Ctrl+C. For A1, start the consumer with `WITNESS_URL=http://127.0.0.1:2590 npm run consume`.

## Capture

`startWitness({ env, store, allow })` (`src/witness.ts`) reads raw `subscribeRepos` frames and turns every head write from an allowed DID into a `WitnessCheckpoint` (`src/capture.ts`). The proof is trimmed to the signed commit, the MST path, and the head record. Each checkpoint must pass `checkCheckpoint` against the key in the publisher's DID document before it is stored; on failure the key is fetched again once, and a checkpoint that still fails is logged and dropped. Checkpoints are never replaced, and a lower seq is stored too, as evidence of a rollback.

## Receipts

Receipt publishing is opt-in. Set `WITNESS_PUBLISH_RECEIPTS=true` when running `npm run witness` to have the process log in with `WITNESS_DID` and write `dev.trustlab.receipt` records. Their deterministic rkey is derived from publisher DID, stream, and commit revision, so repeated writes of the same observation replace the same record. Writes happen asynchronously and do not block checkpoint capture; errors are logged. The receipt includes the publisher DID, stream, seq, head CID, publisher commit CID, and observed time.

On the local stack, the witness account lives on the publisher's PDS, which also holds its signing key. A receipt there proves nothing against a dishonest PDS; it is independent evidence only when the witness runs on its own PDS. `verifyReceipt` currently reads the full witness repo CAR, whose size grows with each receipt.

`store` is anything with `add(cp)`, such as `CheckpointStore`. Cursor and gap tracking remain tracked as #78.

## S1: the S0 server as a source

`startHttpWitness({ url, publicKey, streams, store })` (`src/sources/http.ts`) witnesses the S0 signed HTTP server (#83) for S1 (#85). S0 has no feed, so it polls `GET /streams/:stream/head` for each configured stream, every second by default (`intervalMs`), and `poll()` runs one round now. Each signed head becomes a checkpoint (`signedHeadCheckpoint`) whose proof is the signed head, and it must pass `checkCheckpoint` against the configured key before it goes into the same store as AT's, so the API serves it the same way.

An S1 checkpoint's `did` and `signingKey` are the server's `did:key`, `headCid` and `commitCid` are the CID of the signed bytes, `rev` is the head's seq, and `proofCar` is the base64 JSON of `{ head, sig }`. `isSignedHeadCheckpoint` in `@trustlab/contracts` lists the fields, and `checkCheckpoint` checks them. A consumer checks it against the key it was configured with: `verifyCheckpoint({ ...cp, signingKey: publicKey })`.

A head that fails is logged and dropped. A stream with no head yet (404) is skipped. An unreachable server or an error status is logged when it starts and when it ends, and polling goes on. A head that changes and changes back between two polls is never seen: the interval is how long a rewrite can go unnoticed.

## Store

`CheckpointStore` (`src/store.ts`) keeps checkpoints in SQLite (`node:sqlite`). It is append-only: `add(cp)` returns `"duplicate"` for a checkpoint with the same DID, stream, seq, and commit CID, and never changes a stored row. Two different commits at one seq are both kept, since that is the evidence of a rewrite.

`list(did, stream)` and `latest(did, stream)` return checkpoints in the order the witness saw them, newest first, not sorted by seq. After a rollback, `latest` is the lower head the publisher now claims, and the higher one stays in `list`. The auditor checks every checkpoint, not only the latest (#80).

## API

`startWitnessApi({ store, port, host })` (`src/api.ts`) serves the store over Node's `http` server (#76). It is read-only and has no auth: a checkpoint is evidence anyone can check offline with `verifyCheckpoint`. It listens on `127.0.0.1` and on `WITNESS_PORT`, or 2590 when that is unset.

| Request                                       | Answer                                                                                                                           |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `GET /checkpoints?did=…&stream=…`             | 200 with `CheckpointsResponse`: every checkpoint of the stream, newest first, as `list` returns them. An unknown stream is `[]`. |
| A missing, repeated, or bad `did` or `stream` | 400. `did` must be a DID (`isDid`, so the S0 `did:key` works too) and `stream` a stream name.                                    |
| Any other method on `/checkpoints`            | 405 with `Allow: GET, HEAD`                                                                                                      |
| Any other path                                | 404                                                                                                                              |

Errors are `{ "error": "<Name>", "message": "…" }`. A store failure is a 500 that does not repeat the error, which is logged instead.

AI agents: read [AGENTS.md](../../AGENTS.md) first.
