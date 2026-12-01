# @trustlab/witness

Captures signed heads and proofs, and serves checkpoints.

- **Team:** Trust
- **System:** Witness (WIT)

## Run

`npm run witness` captures the heads of the publisher in `.env.local` into `witness.db` and serves them at `http://127.0.0.1:2590/checkpoints`. `--db <path>` picks another database file. Set `WITNESS_PORT` for another port. Stop with Ctrl+C. For A1, start the consumer with `WITNESS_URL=http://127.0.0.1:2590 npm run consume`.

## Capture

`startWitness({ env, store, allow })` (`src/witness.ts`) reads raw `subscribeRepos` frames and turns every head write from an allowed DID into a `WitnessCheckpoint` (`src/capture.ts`). The proof is trimmed to the signed commit, the MST path, and the head record. Each checkpoint must pass `checkCheckpoint` against the key in the publisher's DID document before it is stored; on failure the key is fetched again once, and a checkpoint that still fails is logged and dropped. Checkpoints are never replaced, and a lower seq is stored too, as evidence of a rollback.

`store` is anything with `add(cp)`, such as `CheckpointStore`. Cursor and gap tracking are #78, receipts #77.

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
