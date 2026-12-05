// The attack demo against the local stack:
//
//   npm run demo:attack            # pauses for Enter between beats
//   npm run demo:attack -- --auto  # no pauses
//
// A package maintainer publishes safe-merge 1.0.1, then its account swaps
// that release's build for a malicious one. Fresh machines install it in
// hardened containers on an internal Docker network with no internet: the
// plain installer checks the signature and the checksum, and the watched one
// also asks the watcher. Only the plain one runs the malicious postinstall,
// which sends the container's fake secrets to the attacker's container.
//
// It resets the local stack first, as the harness does, and removes its own
// containers and network at the end. Logs and tarballs go to demo-out/attack/.
import { spawn } from "node:child_process";
import { copyFile, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  EVENT_NSID,
  eventRkey,
  HEAD_NSID,
  headRkey,
  loadLocalEnv,
} from "@trustlab/contracts";
import {
  login,
  publishEvent,
  readEvent,
  recordCid,
  type PublisherSession,
  workloadCreatedAt,
} from "@trustlab/publisher";
import { askWatcher, PACKAGE_STREAM, sha256, shortSum } from "../src/index.js";
import { beat, bold, dim, resetStack, ROOT, run, waitFor } from "./shared.js";

const OUT = join(ROOT, "demo-out", "attack");
const LOG = join(OUT, "stack.log");
const IMAGE = "trustlab-demo";
const NET = "trustlab-demo-attack";
const SERVERS = ["trustlab-demo-artifacts", "trustlab-demo-attacker"];
const JOINED = [
  ["trustlab-pds-1", "pds"],
  ["trustlab-plc-1", "plc"],
  ["trustlab-witness-1", "witness"],
] as const;
const AUTO = process.argv.includes("--auto");
const MIRROR = { name: "Mirror", url: "http://127.0.0.1:2590" };

/** What one victim container did. */
interface Victim {
  host: string;
  watched: boolean;
  code: number;
}

/**
 * Pack one build of safe-merge 1.0.1 into its own folder.
 *
 * @param build - `genuine` or `malicious`.
 * @returns The tarball's path and checksum.
 */
async function pack(build: string): Promise<{ path: string; sum: string }> {
  const dir = join(OUT, "build", build);
  await mkdir(dir, { recursive: true });
  await run("npm", [
    "pack",
    join("tools", "demo", "attack", "packages", build),
    "--pack-destination",
    dir,
  ]);
  const path = join(dir, "safe-merge-1.0.1.tgz");
  return { path, sum: sha256(await readFile(path)) };
}

/**
 * Remove the demo's containers and network. Missing ones are fine.
 */
async function teardown(): Promise<void> {
  await run("docker", ["rm", "-f", ...SERVERS]).catch(() => "");
  for (const [container] of JOINED) {
    await run("docker", ["network", "disconnect", NET, container]).catch(
      () => "",
    );
  }
  await run("docker", ["network", "rm", NET]).catch(() => "");
}

/**
 * Run one fresh machine: a hardened container on the internal network with
 * fake secrets in its environment and in its project's .env, which installs
 * safe-merge@1.0.1 with the demo installer. Its output is printed as it runs.
 *
 * @param host - Its hostname, which the attacker sees.
 * @param watched - Whether it asks the watcher.
 * @param did - The maintainer's DID.
 * @returns Its exit code.
 */
async function machine(
  host: string,
  watched: boolean,
  did: string,
): Promise<Victim> {
  console.log(
    `\n  ${bold(host)}  $ trustlab get safe-merge@1.0.1${watched ? " --watched" : ""}`,
  );
  const env = {
    HOME: "/work",
    TMPDIR: "/work",
    npm_config_cache: "/work/.npm",
    npm_config_update_notifier: "false",
    DEMO_SANDBOX: "1",
    NPM_TOKEN: `npm_demo_${host}_not_a_real_token`,
    AWS_ACCESS_KEY_ID: "AKIADEMONOTAREALKEY",
    AWS_SECRET_ACCESS_KEY: "demo/not/a/real/secret/key",
    FAKE_DOTENV:
      "DATABASE_URL=postgres://app:demo-password@db/app\\nSTRIPE_KEY=sk_demo_not_a_real_key",
    PUBLISHER_DID: did,
    PDS_URL: "http://pds:2583",
    PLC_URL: "http://plc:2582",
    ARTIFACTS_URL: "http://artifacts:8080",
    ...(watched ? { WITNESS_URLS: "Mirror=http://witness:2590" } : {}),
  };
  const child = spawn(
    "docker",
    [
      "run",
      "--rm",
      "--name",
      `trustlab-demo-${host}`,
      "--hostname",
      host,
      "--network",
      NET,
      "--read-only",
      "--tmpfs",
      "/work:rw,size=128m,uid=1000,gid=1000,mode=0700",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--memory",
      "512m",
      "--cpus",
      "1",
      "--pids-limit",
      "256",
      ...Object.entries(env).flatMap(([name, value]) => [
        "-e",
        `${name}=${value}`,
      ]),
      IMAGE,
      "sh",
      "-c",
      'mkdir -p /work/app && printf "%b\\n" "$FAKE_DOTENV" > /work/app/.env && exec node --import tsx tools/demo/scripts/get.ts "$@"',
      "sh",
      "safe-merge@1.0.1",
      ...(watched ? ["--watched"] : []),
    ],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on("line", (line) => {
      if (/ExperimentalWarning|trace-warnings|^npm notice/.test(line)) return;
      console.log(`  ${dim("│")} ${line}`);
    });
  }
  const code = await new Promise<number>((resolve) =>
    child.on("close", (exit) => resolve(exit ?? 1)),
  );
  return { host, watched, code };
}

/**
 * Wait until the watcher holds the head at `seq` with `cid`.
 *
 * @param did - The maintainer's DID.
 * @param seq - The head's seq.
 * @param cid - The head event's CID.
 */
async function witnessed(did: string, seq: number, cid: string): Promise<void> {
  await waitFor(async () => {
    const answer = await askWatcher(MIRROR, { did, stream: PACKAGE_STREAM });
    return (
      answer.checkpoints !== "unreachable" &&
      answer.checkpoints.some((cp) => cp.seq === seq && cp.eventCid === cid)
    );
  }, `the watcher to store #${seq}`);
}

/**
 * What the compromised account writes: the release at `seq`, the stream's
 * head, with another tarball's checksum, in one signed commit. The link to
 * the previous event stays valid, so only a witness can tell.
 *
 * @param session - The maintainer's session.
 * @param seq - The release to replace; it must be the head.
 * @param checksum - The malicious tarball's checksum.
 * @returns The new event CID.
 */
async function swapRelease(
  session: PublisherSession,
  seq: number,
  checksum: string,
): Promise<string> {
  const event = await readEvent(session, PACKAGE_STREAM, seq);
  if (event === null) throw new Error(`no release at #${seq}`);
  const value = { ...event, payload: { ...event.payload, checksum } };
  const cid = await recordCid(value);
  const latest = await session.agent.com.atproto.sync.getLatestCommit({
    did: session.did,
  });
  await session.agent.com.atproto.repo.applyWrites({
    repo: session.did,
    swapCommit: latest.data.cid,
    writes: [
      {
        $type: "com.atproto.repo.applyWrites#update",
        collection: EVENT_NSID,
        rkey: eventRkey(PACKAGE_STREAM, seq),
        value: { ...value },
      },
      {
        $type: "com.atproto.repo.applyWrites#update",
        collection: HEAD_NSID,
        rkey: headRkey(PACKAGE_STREAM),
        value: { $type: HEAD_NSID, stream: PACKAGE_STREAM, seq, eventCid: cid },
      },
    ],
  });
  return cid;
}

await rm(OUT, { recursive: true, force: true });
await mkdir(join(OUT, "artifacts"), { recursive: true });
console.log(bold("Attack demo") + dim(`  (logs in ${OUT})`));
console.log("Resetting the local AT network in Docker, as the harness does…");
await resetStack(LOG);
const local = loadLocalEnv();
const session = await login(local);
const did = local.PUBLISHER_DID;
console.log("Building the demo image (the first build takes a minute)…");
await run(
  "docker",
  ["build", "-t", IMAGE, "-f", "tools/demo/attack/Dockerfile", "."],
  LOG,
);
const genuine = await pack("genuine");
const malicious = await pack("malicious");
const artifact = join(OUT, "artifacts", "safe-merge-1.0.1.tgz");
await copyFile(genuine.path, artifact);

await teardown();
const victims: Victim[] = [];
let attackerLog = "";
try {
  await run("docker", ["network", "create", "--internal", NET]);
  for (const [container, alias] of JOINED) {
    await run("docker", [
      "network",
      "connect",
      "--alias",
      alias,
      NET,
      container,
    ]);
  }
  const server = (
    name: string,
    alias: string,
    script: string,
    mount: string[] = [],
  ) =>
    run("docker", [
      "run",
      "-d",
      "--name",
      name,
      "--network",
      NET,
      "--network-alias",
      alias,
      "--read-only",
      "--cap-drop",
      "ALL",
      ...mount,
      IMAGE,
      "node",
      script,
    ]);
  await server(
    SERVERS[0] ?? "",
    "artifacts",
    "tools/demo/attack/artifacts.mjs",
    ["-v", `${join(OUT, "artifacts")}:/srv:ro`],
  );
  await server(
    SERVERS[1] ?? "",
    "evil.example",
    "tools/demo/attack/attacker.mjs",
  );
  for (const name of SERVERS) {
    await waitFor(
      async () => (await run("docker", ["logs", name])).includes("listening"),
      `${name} to listen`,
    );
  }
  const probe = await run("docker", [
    "run",
    "--rm",
    "--network",
    NET,
    IMAGE,
    "node",
    "-e",
    "fetch('https://registry.npmjs.org', { signal: AbortSignal.timeout(5000) }).then(() => console.log('REACHED'), () => console.log('NO ROUTE'))",
  ]);
  if (!probe.includes("NO ROUTE")) {
    throw new Error(`a container on ${NET} reached the internet; stopping`);
  }
  console.log(
    dim(
      `Internal network ${NET}: pds, plc, witness, artifacts, evil.example, and the victims.`,
    ),
  );
  console.log(dim("  checked: a container on it cannot reach the internet"));

  await beat("The maintainer publishes", AUTO);
  const releases = [
    {
      name: "date-kit",
      version: "2.0.0",
      checksum: sha256(Buffer.from("date-kit 2.0.0")),
    },
    {
      name: "env-check",
      version: "1.4.0",
      checksum: sha256(Buffer.from("env-check 1.4.0")),
    },
    { name: "safe-merge", version: "1.0.1", checksum: genuine.sum },
  ];
  let head = { seq: 0, cid: "" };
  for (const payload of releases) {
    const published = await publishEvent(session, {
      stream: PACKAGE_STREAM,
      kind: "release",
      payload,
      createdAt: (seq) => workloadCreatedAt(1, seq),
    });
    head = { seq: published.seq, cid: published.cid };
    console.log(
      `  #${published.seq} ${payload.name} ${payload.version}  ${shortSum(payload.checksum)}`,
    );
  }
  await witnessed(did, head.seq, head.cid);
  console.log("  the watcher stored a signed snapshot of each release");

  await beat("Two fresh machines install safe-merge@1.0.1", AUTO);
  victims.push(await machine("laptop-1", false, did));
  victims.push(await machine("laptop-2", true, did));

  await beat("The maintainer's account is compromised", AUTO);
  await copyFile(malicious.path, artifact);
  const swapped = await swapRelease(session, head.seq, malicious.sum);
  console.log(
    `  the artifact store now serves another build as safe-merge-1.0.1.tgz (${shortSum(malicious.sum)})`,
  );
  console.log(
    `  release #${head.seq} rewritten with that checksum, in one signed commit`,
  );
  await witnessed(did, head.seq, swapped);
  console.log(
    "  the watcher stores the new head too: it remembers, it doesn't judge",
  );

  await beat("Two more fresh machines install safe-merge@1.0.1", AUTO);
  victims.push(await machine("ci-runner-1", false, did));
  victims.push(await machine("ci-runner-2", true, did));

  await beat("Meanwhile, on evil.example", AUTO);
  attackerLog = await run("docker", ["logs", SERVERS[1] ?? ""]);
  for (const line of attackerLog.trim().split("\n")) {
    console.log(`  ${dim("│")} ${line}`);
  }
} finally {
  await teardown();
}

const stole = (host: string) => attackerLog.includes(`from ${host}`);
const code = (host: string) => victims.find((v) => v.host === host)?.code;
const checks: [string, boolean][] = [
  [
    "before the swap, both machines install",
    code("laptop-1") === 0 && code("laptop-2") === 0,
  ],
  [
    "nothing is sent to the attacker before the swap",
    !stole("laptop-1") && !stole("laptop-2"),
  ],
  ["after the swap, the plain installer installs", code("ci-runner-1") === 0],
  ["the attacker receives its secrets", stole("ci-runner-1")],
  ["the watched installer refuses", code("ci-runner-2") === 2],
  ["the attacker receives nothing from it", !stole("ci-runner-2")],
];
console.log("");
for (const [what, ok] of checks) {
  console.log(`${ok ? "match   " : "MISMATCH"}  ${what}`);
}
const passed = checks.filter(([, ok]) => ok).length;
console.log(`\n${passed} of ${checks.length} checks pass.`);
process.exitCode = passed === checks.length ? 0 : 1;
