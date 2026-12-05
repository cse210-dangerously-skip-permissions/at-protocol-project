# Results run

The results run for #97: every scenario in the suite (#81), three times in each of ADR-007's four configurations. This file reports what was measured and how it compares with ADR-007's predictions. The write-up that draws conclusions from it is #98.

## How it was run

- **When:** 2026-12-02, 23:11–23:56 UTC.
- **Where:** Apple M4, macOS 26.6.2, Docker 29.8.2, Node.js 26.4.0, from the `huangxinxinyu/results-run` branch (main at 2d2bb34 plus #194 and #195).
- **Command:**

  ```sh
  npm run harness -- --scenario all --config A0,A1,S0,S1 --runs 3
  npm run harness:report -- results/final/2026-12-02
  ```

- The runner resets and seeds the local stack before every run, in all four configurations, so each run starts from empty volumes. In S0 and S1 the signed HTTP server is a fresh in-memory one per run.
- `results/results.csv` has one line per run with its prediction and measurements. `results/results.json` has the raw rows, including verdict evidence. Each row's `runId` matches the `RUN_ID` in the publisher and witness logs.

## Results

### Verdicts

Each cell lists the verdicts seen and how many runs matched ADR-007's prediction.

| Scenario                 | S0                            | S1                            | A0                            | A1                            |
| ------------------------ | ----------------------------- | ----------------------------- | ----------------------------- | ----------------------------- |
| `interior-edit`          | conflict (broken-link) 3/3    | conflict (broken-link) 3/3    | conflict (broken-link) 3/3    | conflict (broken-link) 3/3    |
| `suffix-rewrite`         | accept (no-witness) 3/3       | conflict (rewritten) 3/3      | accept (no-witness) 3/3       | conflict (rewritten) 3/3      |
| `truncation`             | accept (no-witness) 3/3       | conflict (truncated) 3/3      | accept (no-witness) 3/3       | conflict (truncated) 3/3      |
| `rewrite-before-witness` | accept (no-witness) 3/3       | accept (extends-witness) 3/3  | accept (no-witness) 3/3       | accept (extends-witness) 3/3  |
| `signed-withdrawal`      | accept (no-witness) 3/3       | accept (extends-witness) 3/3  | accept (no-witness) 3/3       | accept (extends-witness) 3/3  |
| `pds-unreachable`        | unknown (pds-unreachable) 3/3 | unknown (pds-unreachable) 3/3 | unknown (pds-unreachable) 3/3 | unknown (pds-unreachable) 3/3 |

### Witness claim

| Measurement                                                                   | S0  | S1  | A0  | A1  |
| ----------------------------------------------------------------------------- | --- | --- | --- | --- |
| Witness detection (`conflict` on `suffix-rewrite`, `truncation`)              | 0/6 | 6/6 | 0/6 | 6/6 |
| False conflicts (`conflict` on `signed-withdrawal`, `rewrite-before-witness`) | 0/6 | 0/6 | 0/6 | 0/6 |

### Overhead

Medians and p95 are over every run in the configuration that has the measurement. p95 uses the nearest rank.

| Measurement                            | S0              | S1                  | A0                   | A1                   |
| -------------------------------------- | --------------- | ------------------- | -------------------- | -------------------- |
| Proof bytes per checkpoint, median     | –               | 208                 | –                    | 768.97               |
| Verification ms per checkpoint, median | –               | 1.79                | –                    | 2.66                 |
| Rebuild ms (`recovery`), p95           | 9.38 (median 7) | 14.15 (median 7.02) | 38.15 (median 17.87) | 31.78 (median 17.02) |
| Checkpoints verified                   | 0/0             | 84/84               | 0/0                  | 87/87                |

The checkpoint counts per run were the same in all three runs of every cell. S1 holds 5 checkpoints on `truncation` where A1 holds 6; see "Differences between the setups" below.

## Against ADR-007's predictions

### Verdicts

All 72 runs gave the predicted verdict and reason, and all three runs of each cell agreed. None of the conditions in "What would disprove the hypothesis" occurred.

- **Witness claim:** holds. A1 returned `conflict` on all 6 witness-only runs and A0 on none. Neither returned `conflict` on `signed-withdrawal` or `rewrite-before-witness`. `interior-edit` is caught by the chain in all four configurations, so it is left out of the detection rate.
- **AT claim, integrity:** S1 and A1 gave identical verdicts on every scenario, as predicted. AT adds nothing to detection here, so the AT claim rests on onboarding, recovery, and overhead.

### Overhead

| Measurement                     | Predicted            | Measured                              | Within range?      |
| ------------------------------- | -------------------- | ------------------------------------- | ------------------ |
| Proof bytes per checkpoint, S1  | About 200 B          | 208 B                                 | Yes                |
| Proof bytes per checkpoint, A1  | 1–3 KB, 5–20× S1     | 769 B median (872–952 B max), 3.7× S1 | No, smaller        |
| Verification per checkpoint, S1 | Under 1 ms           | 1.79 ms median                        | No, slower         |
| Verification per checkpoint, A1 | 2–15 ms, 3–20× S1    | 2.66 ms median, 1.5× S1               | Time yes, ratio no |
| Rebuild (`recovery`) p95, S0    | Under 1 s            | 9.4 ms                                | Yes                |
| Rebuild (`recovery`) p95, A1    | Under 1 s, 1.5–5× S0 | 31.8 ms, 3.4× S0 (A0: 38.2 ms, 4.1×)  | Yes                |

AT costs more on all three, and the cost is small in absolute terms, as predicted. Notes for #98 on the misses:

- **A1 proofs are smaller than predicted.** The stream has 5 or 6 events, so the MST path to the head record is short. ADR-007 sized the range for tens of events. The AT proof grows with the log of the repo size and S1's does not, so the ratio should grow with a larger workload; this run does not measure that.
- **The verification ratio is below 3×.** The A1 audit resolves the publisher's DID once, before verifying, and the timer covers only the verifier. ADR-007 predicted "within 2× of S1" for that cached case, and 1.5× is inside it.
- **Rebuild time:** the PDS runs in Docker and the S0 server runs in the harness process, so part of the gap is the extra network hop, not AT's work. See below.

## Differences between the setups

ADR-007 says a difference in anything held fixed has to be reported. These are the ones in this run:

- **Where the server runs.** The PDS and PLC run in Docker; the S0 server runs in-process on `127.0.0.1`. This doesn't change verdicts, but it inflates A0/A1 rebuild times against S0/S1.
- **`pds-unreachable`.** On AT the fault proxy (#56) cuts only the consumer's link and the PDS keeps running. On S0 the lab stops the server. The witness has stored every head before the cut in both, so the verdict doesn't depend on it.
- **`truncation` checkpoint count.** Truncating to seq 3 re-signs the seq 3 head. On S0 that head and its signature are byte-for-byte the head the witness already stored, so it is a duplicate and S1 keeps 5 checkpoints. On AT the truncation is a new commit with a new rev, so A1 keeps 6. Both detect the truncation from the seq 5 checkpoint.
- **Compose services.** Since #187, `stack:up` also starts the consumer and witness containers. They ran during every run, but the harness neither queries them nor counts their checkpoints.

## Superseded runs

`results/superseded.json` keeps 21 earlier rows that this table replaces. All 21 gave the predicted verdict; they were rerun because their measurements weren't comparable:

- **First S1 pass (18 rows).** The S1 lab polled the witness once after all five events were published, not after each one, so S1 held 1–2 checkpoints where A1 held 5–6. ADR-007 requires the same capture trigger. Fixed in #194 ("capture every S1 head") and rerun.
- **First A1 `truncation` pass (3 rows).** The harness waited for a checkpoint with the truncated head's seq and CID, which the witness already held from before the truncation, so run 3 audited before the witness stored the truncation commit (5 checkpoints instead of 6). Fixed in #195 and rerun.

## Not measured

From ADR-007's "Measurements to collect":

- **`chainWalkLength`**: `metricKeys` defines it, but no scenario records it.
- **Missing and duplicate events, final-view equality**: not computed by the suite.
- **Onboarding steps and failures**: described by hand in #98, as ADR-007 says.
