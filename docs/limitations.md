# Known limitations

What the PoC does not handle, what the auditor returns when it happens, and why. Each section names the issue that tracks it.

## Signing key rotation (#96)

An AT publisher can rotate the signing key in its DID document. The PoC has no record of which keys were valid when, so a rotation leaves old checkpoints that the auditor cannot check.

### What the witness stores

When the witness captures a head, it checks the commit against the key in the publisher's DID document at that moment and stores that key in the checkpoint as `signingKey` (#46). If the check fails, it fetches the DID document again, uncached, in case the key just rotated (`services/witness/src/witness.ts`). Every stored checkpoint was therefore valid under the key the publisher had when the witness saw it.

### What the auditor does after a rotation

The auditor never checks a proof against the stored `signingKey`. It checks it against the key in the publisher's DID document now (ADR-003 rule 3), because a dishonest witness could sign a fake commit with its own key, store that key, and frame an honest publisher.

After a rotation, then:

- Checkpoints from before the rotation fail verification. The proof is still intact and still verifies against the stored key, but the auditor cannot tell "this key was the publisher's key until the rotation" from "the witness made this key up". The current DID document only shows the current key.
- Checkpoints from after the rotation verify as usual.

`compareWithWitness` (#80) then returns:

| Situation                                                          | Verdict                                 |
| ------------------------------------------------------------------ | --------------------------------------- |
| The chain is broken                                                | `conflict`, as without a witness        |
| A post-rotation checkpoint contradicts the chain                   | `conflict` (`rewritten` or `truncated`) |
| Otherwise, while any pre-rotation checkpoint is still in the store | `unknown` (`bad-evidence`)              |

The auditor should return `unknown` whenever a checkpoint's stored `signingKey` differs from the key in the DID document. Without verifiable key history it cannot tell a rotation from a forgery, and ADR-003 rule 4 says failed evidence never counts toward `conflict`. `unknown` is the right answer for both cases: it does not frame an honest publisher, and it does not accept on evidence it skipped.

### Consequences

- **An honest publisher that rotates gets `unknown` on every later audit,** for as long as the witness keeps its pre-rotation checkpoints. Nothing in P0 expires them.
- **A dishonest publisher can turn `conflict` into `unknown`.** It rewrites or truncates history the witness saw, then rotates its key. The only checkpoints that contradict the new chain are from before the rotation, so none of them verify. It cannot get `accept` this way, only `unknown`.
- **On S0 and S1 a key change is a new publisher.** S0 has no DID: the consumer is configured with the public key, and the key is the publisher's name (`did` on each event is the key). Reconfiguring a consumer with a new key means asking the witness about a name it has no checkpoints for, so S1 falls back to `accept` (`no-witness`) and loses the history it had. AT at least reports `unknown`. ADR-007 lists rotation as a difference between the setups, but no scenario measures it.
- **The results are not affected.** No scenario in the suite (#81) rotates a key, so ADR-007's predictions and the results run (#97) do not depend on this.

### What would fix it

The auditor needs to check that the stored key was the publisher's key when the witness saw the head. For `did:plc`, the PLC keeps a signed, hash-linked log of every DID document operation (`GET /:did/log/audit`). The auditor could accept a checkpoint whose `signingKey` appears in that log, with a rev between the operation that added the key and the one that removed it. This needs a trusted time for both the PLC operations and the commit rev, and the publisher's rotation keys, which sign PLC operations, become part of what has to stay uncompromised. It is not built in P0. ADR-003 lists it as out of scope and maps it to `unknown` instead of a fourth verdict. [future-work.md](future-work.md#1-check-checkpoints-against-the-publishers-key-history) says what the check would give, what it would not, and what the signed HTTP baseline would need for the same result.
