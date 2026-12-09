# AT Protocol Project

This project tests whether AT Protocol helps a consumer catch a publisher rewriting its own history. A publisher writes a hash-chained event stream to its AT repo, where each event names the CID of the one before it. An independent witness keeps the publisher-signed proof of every stream head it sees. An auditor checks the publisher's current history against the chain and those proofs, and returns `accept`, `conflict`, or `unknown`. The same experiment runs on a signed HTTP server for comparison. Everything runs on a local AT network in Docker.

The original plan is in [design-at-proto](https://github.com/cse210-dangerously-skip-permissions/design-at-proto). [docs/architecture.md](docs/architecture.md) describes what was built and where it differs from that plan. The measured results are in [docs/results.md](docs/results.md), and the known limitations in [docs/limitations.md](docs/limitations.md). What we would build next, and the prior art, are in [docs/future-work.md](docs/future-work.md).

## Run the stack

From a fresh clone to a running local AT network (a PDS and a PLC directory in Docker) should take under 30 minutes, most of it the first image build.

You need:

- Git
- Node.js 22.19 or newer. `node -v` shows yours.
- Docker with Compose, running: Docker Desktop or OrbStack on macOS, Docker Desktop on Windows, Docker Engine with the Compose plugin on Linux. `docker info` should succeed.
- Ports 2582, 2583, and 2590 free

Then:

```sh
git clone https://github.com/cse210-dangerously-skip-permissions/at-protocol-project.git
cd at-protocol-project
nvm install        # if you use nvm; installs and selects the newest Node 22 from .nvmrc
npm install
npm run stack:up
```

`npm install` also sets up the pre-commit hook that formats staged files. npm 11 may warn that esbuild and fsevents have install scripts not covered by `allowScripts`. That warning is safe to ignore: `tsx` still works without them.

`npm run stack:up` starts the containers, checks them end to end, and creates the seed accounts. It worked when the output ends with:

```
All checks passed.
Seeding the local AT network:
  ok    publisher.test created (did:plc:...)
  ok    witness.test created (did:plc:...)
Wrote .../.env.local.
```

`.env.local` at the repo root now holds the seed accounts' DIDs and passwords, which services read. Stop the stack with `npm run stack:down`; your data is kept. [infra/README.md](infra/README.md) covers every stack command, what the checks test, and how to use the network from code.

### Troubleshooting

#### `Cannot connect to the Docker daemon` or `failed to connect to the docker API`

Start Docker Desktop or OrbStack (on Linux, the Docker service). When `docker info` succeeds, run `npm run stack:up` again. Skip the suggested `stack:logs`: it needs Docker too.

#### `Docker is not installed or not on your PATH`

Install Docker (see "You need" above), then run `npm run stack:up`.

#### `port is already allocated`, `address already in use`, `HTTP 404 from http://localhost:2583/xrpc/_health`, or `could not connect to http://localhost:2583`

Another program is using port 2582 or 2583.

1. Find it: `lsof -nP -iTCP:2583 -sTCP:LISTEN` on macOS or Linux, `netstat -ano | findstr :2583` on Windows. Do the same for 2582.
2. Stop that program. If it is the stack from another clone, run `npm run stack:down` there.
3. Run `npm run stack:down`, then `npm run stack:up`.

#### `The stack scripts need Node.js 22.19 or newer`, or `npm install` warns `EBADENGINE`

Run `nvm install` (or install Node 22.19+ another way), check `node -v`, then run `npm install` again.

#### The first `stack:up` sits for several minutes

This is normal: it downloads images and builds the PLC server. Let it run; it waits up to 15 minutes. If the build stops on a network error, run `npm run stack:up` again.

#### You deleted or lost `infra/.env` or `.env.local`

Run `npm run stack:reset`, then `npm run stack:up`. Do this even if `stack:up` still passes: without the original `infra/.env`, updating the seed accounts' DIDs fails with `Invalid signature on op`. Reset deletes all accounts and records, so the seed accounts get new DIDs.

#### You have two clones of the repo

They share one stack. Run the stack from one clone only, or run `npm run stack:reset` when you switch.

#### Anything else

Run `npm run stack:logs` to see what the PDS or PLC reported. For a clean start, run `npm run stack:reset`, then `npm run stack:up`.

## Run the experiment

`stack:up` also starts the witness, which serves checkpoints at `http://127.0.0.1:2590/checkpoints`, and a consumer in Docker. To watch a verdict by hand, run a local consumer that asks that witness, in its own terminal:

```sh
WITNESS_URL=http://127.0.0.1:2590 npm run consume
```

Then, in another:

```sh
npx trustlab publish --stream releases --count 5 --seed 1   # five chained events
npx trustlab tamper rewrite --stream releases --from 3      # rewrite the suffix
npx trustlab audit                                          # verdicts from the local consumer.db
```

The audit shows `conflict` (`rewritten`). It shows `unknown` (`stale`) once the consumer has been stopped for 30 seconds.

To run the scenario suite that produced [docs/results.md](docs/results.md), in all four setups (A0, A1, S0, S1, explained in [docs/architecture.md](docs/architecture.md#the-four-setups)):

```sh
npm run harness -- --scenario all --config A0,A1,S0,S1 --runs 3
```

Each run resets the stack, so don't run it against data you want to keep. `npx trustlab --help` lists every command; [tools/harness/README.md](tools/harness/README.md) lists every scenario.

## Commands

| Command                 | What it does                                                         |
| ----------------------- | -------------------------------------------------------------------- |
| `npm test`              | Unit tests (`src/**/*.test.ts` in any package, plus `infra/scripts`) |
| `npm run test:coverage` | Unit tests plus the coverage baseline check                          |
| `npm run lint`          | ESLint across every package                                          |
| `npm run typecheck`     | `tsc` in strict mode, whole repo                                     |
| `npm run docs`          | Builds API docs in `dist/docs/`                                      |
| `npm run format:check`  | Prettier check only                                                  |
| `npm run format`        | Prettier, writing fixes                                              |

## Layout

This is an npm workspaces monorepo. Each package's README names the team that owns it.

| Path                 | What lives there                                    |
| -------------------- | --------------------------------------------------- |
| `lexicons/`          | AT Protocol Lexicon definitions                     |
| `packages/contracts` | Shared types; the only code services share          |
| `packages/auditor`   | Chain validation, witness comparison, verdicts      |
| `packages/recovery`  | `getRepo` snapshot fetch and view rebuild           |
| `services/publisher` | Publishes events and stream heads                   |
| `services/consumer`  | Verified firehose subscription, view, checkpoint    |
| `services/witness`   | Captures signed heads and proofs, serves them       |
| `tools/cli`          | The `trustlab` command-line interface               |
| `tools/harness`      | Experiment harness                                  |
| `infra/`             | Docker Compose and scripts for the local AT network |

Import shared packages by name, such as `@trustlab/contracts`. Services must not import each other's internals.

## Architecture and contracts

[docs/architecture.md](docs/architecture.md) shows how the publisher, PDS, witness, consumer, and auditor fit together, the verdict rules, and where the build differs from the design doc.

The contracts every team depends on:

- Records: `dev.trustlab.event` and `dev.trustlab.head`, in [lexicons/](lexicons/README.md). The rules are in [ADR-004](docs/adr/0004-event-contract.md).
- Types and validators: [packages/contracts](packages/contracts/README.md). Anything read off the network goes through a `parse*` function first.
- Witness API: `GET /checkpoints?did=…&stream=…`, in [services/witness](services/witness/README.md#api).
- Verdicts: `accept`, `conflict`, `unknown`, in [ADR-003](docs/adr/0003-threat-model.md).
- Environment: the `.env.local` variables, in [infra/](infra/README.md#seed-accounts-and-envlocal).

Changing one needs an issue and a review from every team that uses it.

## API documentation

The [API reference](https://cse210-dangerously-skip-permissions.github.io/at-protocol-project/) documents exported types and functions across packages, services, and tools (available after the first Pages deployment).

## Decisions

One ADR per significant decision, in [docs/adr/](docs/adr/). New ones start from [the template](docs/adr/0000-template.md).

| ADR                                         | Decision                                                                      | Status   |
| ------------------------------------------- | ----------------------------------------------------------------------------- | -------- |
| [001](docs/adr/0001-typescript-monorepo.md) | Strict TypeScript in one npm-workspaces monorepo                              | Approved |
| [002](docs/adr/0002-dependency-boundary.md) | What we build ourselves, and every dependency with why it is outside the test | Proposed |
| [003](docs/adr/0003-threat-model.md)        | Threat model, who is trusted, and the rules for each verdict                  | Proposed |
| [004](docs/adr/0004-event-contract.md)      | Event and head records, per-stream seq, `prevEventCid` chain, no edits        | Proposed |
| [005](docs/adr/0005-local-environment.md)   | Local PDS and PLC in Docker Compose, pinned                                   | Proposed |
| [007](docs/adr/0007-predicted-results.md)   | The four setups and the predicted results, fixed before the results run       | Proposed |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).
