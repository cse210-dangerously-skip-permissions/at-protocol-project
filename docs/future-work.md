# Future work

What we would build next, and why. Nothing on this page is built, and none of it has been run. It is here because the results raise a question the experiment was not designed to answer: if a signed HTTP server with a witness catches the same tampering, where does AT start to matter?

## What the results leave open

In the results run ([results.md](results.md)), S1 and A1 gave identical verdicts on every scenario. Detection comes from the hash chain and the witness, and a signed HTTP server can have both. Anyone who is given the server's URL, its public key, and its stream names can run a witness against it, and several can watch the same server independently. Independent witnesses are therefore not something AT adds. They are not new either: see [Prior art](#prior-art).

The two setups do differ in the code, in ways no scenario measures.

|                                             | Signed HTTP server with a witness (S1)                                                                                       | AT with a witness (A1)                                                                                |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Who the publisher is                        | Its public key. The key is the only name it has                                                                              | A DID, which stays the same when the key changes                                                      |
| What a witness needs before it can start    | The server's URL, its public key, and the names of the streams, all configured by hand                                       | The PDS's firehose. Stream names come from the commits                                                |
| How a witness learns of a change            | It polls each stream's head, every second by default. A head that changes and changes back between two polls is never seen   | The firehose pushes every commit while the witness is connected                                       |
| After the publisher changes its signing key | A new key is a new publisher. The witness's checkpoints stay under the old key, so the audit returns `accept` (`no-witness`) | Checkpoints from before the change fail verification, so the audit returns `unknown` (`bad-evidence`) |

- **The first three rows are in the code:** `services/witness/src/sources/http.ts` for S1 and `services/witness/src/witness.ts` for A1. ADR-007 holds the capture trigger equal so that the comparison is fair, and the S1 lab turns the poll timer off and polls by hand after every write (`tools/harness/src/scenarios/baseline-lab.ts`). The results therefore say nothing about what polling misses.
- **The last row is predicted, not observed.** It follows from ADR-003's rules and is described in [limitations.md](limitations.md). Nothing in the repo changes a key, and only unit tests cover the `bad-evidence` rule.
- **One thing is the same that ADR-007 expected to differ.** ADR-007 has the AT consumer start from a DID and take the PDS address and the signing key from the DID document. In the build only the key comes from there. Every service reads the PDS address from the configured `PDS_URL`, as S1 reads a configured URL.

## What we would build

### 1. Check checkpoints against the publisher's key history

Today, after a key change, every stream on the account audits as `unknown`, whether it was rewritten or not. That is safe, but an honest publisher that rotates gets no answer, and a dishonest one can turn `conflict` into `unknown` ([limitations.md](limitations.md)).

The fix is the one limitations.md describes. A `did:plc` account has an operation log: a signed, hash-linked list of every change to its DID document, served by the PLC directory at `/:did/log/audit`. The auditor would validate that log back to the DID and accept a checkpoint when its `signingKey` is one the log lists for the account. `compareWithWitness` already takes its verifier as an argument, so the rule order in ADR-003 would not change.

- **What it would give:** after a key change, the auditor could still return `accept` for a stream that only grew and `conflict` for one that was rewritten. A publisher could not shed a witness's evidence by rotating its key.
- **What the baseline would need for the same result:** a second key above the signing key, kept offline, that signs the list of signing keys the publisher has used, with that second key given to every reader and witness in advance. That is the root role in TUF. A `did:plc` account already has both parts: its rotation keys, and the operation log they sign. Naming the S1 publisher by its URL instead of its key is a smaller change, and it gets S1 from `accept` to `unknown`, which is where A1 is today.
- **It would not give trusted time.** A commit signed with a retired key verifies whenever it was made. Whoever holds a retired key, for example the thief whose theft caused the rotation, could sign a commit after it, and a dishonest witness could serve that commit as a checkpoint and frame the publisher. An honest witness would not, because it checks each commit against the current key when it arrives. Limiting each key to the revs between the operations that added and removed it needs a clock both sides trust, which the PoC does not have.
- **It would not remove trust in the PLC directory.** Each operation is signed by a key named in the one before, so the directory cannot invent history, but it can withhold the newest operation. The did:plc spec says "Some trust is required in the PLC server."

The first step is to change a key on the local stack and see the audit return `unknown` (`bad-evidence`), as limitations.md predicts. That needs a library for PLC operations, which means a row in ADR-002. It has never been done here.

### 2. A witness for every account on the feed

`startWitness` takes any allow rule, but the entry point (`services/witness/src/main.ts`) allows exactly one DID, `PUBLISHER_DID`. A witness with an open rule would keep checkpoints for every account that writes our records to the PDS, from its first event, with nothing registered by the publisher or anyone else.

- **What it would give:** a reader could audit a publisher that no witness was ever told about.
- **What the baseline would need for the same result:** each publisher registers its URL, key, and stream names with each witness before its first event. A witness that finds publishers nobody registered needs one feed that carries every publisher's changes, which is what an AT relay is.
- **It would not reach past one PDS.** This network has no relay (ADR-005), so "every account" means every account on this server.
- **It needs the saved cursor first (#78).** Without it the witness cannot tell what it missed while it was disconnected. Its store would also grow with every account it sees.

### 3. Follow an account to another PDS

An AT account can move to another PDS and keep its DID. Its DID document is updated with the new server, and in the [migration guide](https://atproto.com/guides/account-migration)'s flow with a new signing key as well. A witness and a reader that take the PDS address from the DID document would follow the account, and the witness's earlier checkpoints would still belong to it. On S1 a new URL and a new key are a new publisher.

This needs a second PDS in Compose, services that read the PDS address from the DID document, and item 1, because the key changes.

### 4. Measure onboarding

The design doc's P0 for the AT claim was to measure onboarding from a DID alone. It was never automated ([architecture.md](architecture.md#where-the-build-differs-from-the-design)), and the results report only what AT costs. Resolving both the PDS address and the key from the DID, then counting the steps and the ways each can fail against S1's hand-configured URL and key, would give the AT claim a measurement that is not a cost.

### 5. A witness anyone can run

Packaging was not a goal of the PoC. The setup goal in the plan was a demo that runs from a fresh clone (#89). The witness already ships as a container: it has a Dockerfile (`services/witness/Dockerfile`) and `stack:up` starts it as a Compose service on port 2590. It only works inside this stack, for three reasons.

- **It reads `.env.local`.** `loadLocalEnv` throws without that file, and only `stack:up` writes it, with the seeded publisher's DID.
- **It watches exactly one account.** The entry point allows only `PUBLISHER_DID` (item 2).
- **The image is the whole monorepo.** The Dockerfile copies the repo, installs every workspace, and runs the TypeScript source through `tsx`.

To make it something another person could point at their own PDS, the entry point would take the PDS address, the PLC directory, and the allow rule (one DID, a list, or everyone) from environment variables, and the witness would be built alone into a small image and published. The same goes for the auditor. `@trustlab/auditor` is the part a reader would install: `validateChain`, `compareWithWitness`, and `verifyCheckpoint` make no network calls. Every workspace is `private` at version 0.0.0 today.

- **What it would give:** someone who does not trust a publisher could start their own witness with one command. Every witness we have run so far is our code on our machine, so this is what would make "independent" true.
- **The record names have to move first.** They are under `dev.trustlab`, a domain we do not own, and ADR-004 requires new names under a domain we control before any record goes to the public network. A witness published before that has nothing to watch outside this stack.
- **It needs the saved cursor too (#78).** A witness that someone else restarts has to know what it missed.

### Already tracked

The witness's saved cursor (#78), witness receipts (#77), the hosted smoke test (#74), and key rotation itself (#96).

## Prior art

The mechanism here is old. A hash-chained log, with independent parties who keep its signed heads so that a rollback or a fork can be proven, is how transparency logs work. We did not invent it. ADR-002 lists the AT event systems we read, Tap and Ramjet.

| System                                                                                      | What it does                                                                                                                                                                               | How it relates                                                |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| [Certificate Transparency](https://www.rfc-editor.org/rfc/rfc9162.html)                     | Append-only logs of issued certificates that anyone can audit. Monitors ask the logs regularly for new entries                                                                             | The same pattern, with one operator per log                   |
| [Go checksum database](https://go.googlesource.com/proposal/+/master/design/25530-sumdb.md) | A transparent log of `go.sum` lines for public modules. The `go` command checks downloads against it                                                                                       | Pins what a published version contained                       |
| [Sigstore's Rekor](https://docs.sigstore.dev/logging/overview/)                             | An immutable, tamper-resistant ledger of metadata from a project's supply chain                                                                                                            | The same pattern. Publishers submit their own entries         |
| [Witness cosigning](https://c2sp.org/tlog-witness)                                          | A witness checks that each checkpoint of a log is consistent with the last one it recorded, then cosigns it                                                                                | Closest to our witness. Ours keeps evidence and does not sign |
| [The Update Framework](https://theupdateframework.io/docs/security/)                        | A root role lists the keys trusted for every other role. Designed against rollback and freeze attacks, and for replacing keys                                                              | What S1 would need for item 1                                 |
| [Keybase sigchains](https://book.keybase.io/docs/server)                                    | Each account has a chain of signed statements, including added and removed keys. Each link carries the hash of the one before, and a Merkle tree makes a rollback by the server noticeable | A name that outlives its keys, with a public history of them  |
| [Secure Scuttlebutt](https://ssbc.github.io/scuttlebutt-protocol-guide/)                    | An identity is a key pair and a feed is an append-only signed log. A user who loses the key has to make a new identity                                                                     | The position S0 and S1 are in                                 |
| [did:plc operation log](https://web.plc.directory/spec/v0.1/did-plc)                        | A signed, hash-linked log of each DID's changes, kept by the PLC directory                                                                                                                 | The key history item 1 would read                             |

What would be new is narrow. With item 1, a reader who starts from an AT account's DID would get a witness-backed verdict on that account's event history that still tells an intact stream from a rewritten one after the account's signing key has changed. The [AT repository spec](https://atproto.com/specs/repository) says "With key rotation, verification of older commit signatures can become ambiguous" and leaves it there. A search on 2026-12-08 found no AT tool that keeps a publisher's signed earlier heads and checks them across a key change. One may exist that the search missed.
