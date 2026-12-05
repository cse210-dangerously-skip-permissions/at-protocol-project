// The installer the attack demo's victim containers run:
//
//   node --import tsx tools/demo/scripts/get.ts safe-merge@1.0.1 [--watched]
//
// It reads the maintainer's DID and the URLs from the environment the demo
// passes in (PUBLISHER_DID, PDS_URL, PLC_URL, ARTIFACTS_URL, and with
// --watched WITNESS_URLS as `name=url,...`), never from .env.local, so the
// package it installs cannot read the stack's passwords. It installs into
// $DEMO_WORK/app (default /work/app) and exits 2 when it refuses.
//
// This file is wiring only: the steps are runInstall in ../src/install.ts.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { IdResolver } from "@atproto/identity";
import { ConsumerStore } from "@trustlab/consumer";
import { pinnedVerifier } from "@trustlab/harness";
import { fetchSnapshot, planRebuild } from "@trustlab/recovery";
import {
  askWatcher,
  auditWithWatchers,
  type InstallDeps,
  PACKAGE_STREAM,
  runInstall,
  type Watcher,
} from "../src/index.js";

/**
 * Read a required environment variable.
 *
 * @param name - Its name.
 * @returns Its value.
 * @throws If it is not set.
 */
function need(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "")
    throw new Error(`${name} is not set`);
  return value;
}

const did = need("PUBLISHER_DID");
const pdsUrl = need("PDS_URL");
const plcUrl = need("PLC_URL");
const artifactsUrl = need("ARTIFACTS_URL");
const work = process.env.DEMO_WORK ?? "/work";
const spec = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
if (spec === undefined) {
  throw new Error("usage: get.ts <name>@<version> [--watched]");
}
const watchers: Watcher[] = process.argv.includes("--watched")
  ? (process.env.WITNESS_URLS ?? "")
      .split(",")
      .filter((entry) => entry.includes("="))
      .map((entry) => {
        const [name = "", url = ""] = entry.split("=");
        return { name, url };
      })
  : [];

const deps: InstallDeps = {
  say: (line) => console.log(line),
  async readStream() {
    const snapshot = await fetchSnapshot({ pdsUrl, plcUrl, did });
    const view = new ConsumerStore(":memory:");
    try {
      view.replaceRepo(did, snapshot.rev, planRebuild(snapshot).events);
      return {
        did,
        events: view.getEvents(did, PACKAGE_STREAM),
        head: snapshot.head[PACKAGE_STREAM],
      };
    } finally {
      view.close();
    }
  },
  ...(watchers.length === 0
    ? {}
    : {
        async audit(events, head) {
          const subject = { did, stream: PACKAGE_STREAM };
          const answers = await Promise.all(
            watchers.map((watcher) => askWatcher(watcher, subject)),
          );
          const resolver = new IdResolver({ plcUrl, fetch: globalThis.fetch });
          const verify = pinnedVerifier(
            await resolver.did.resolveAtprotoKey(did),
          );
          return auditWithWatchers(subject, events, head, answers, verify);
        },
      }),
  async download(name, version) {
    const response = await fetch(`${artifactsUrl}/${name}-${version}.tgz`);
    if (!response.ok) {
      throw new Error(`the artifact store answered ${response.status}`);
    }
    return new Uint8Array(await response.arrayBuffer());
  },
  async install(tarball, file) {
    const app = join(work, "app");
    await mkdir(app, { recursive: true });
    await writeFile(
      join(app, "package.json"),
      JSON.stringify({ name: "demo-app", version: "1.0.0", private: true }),
    );
    const path = join(work, file);
    await writeFile(path, tarball);
    const child = spawn(
      "npm",
      ["install", "--offline", "--no-audit", "--no-fund", "--no-save", path],
      { cwd: app, stdio: "inherit" },
    );
    const [code] = (await once(child, "close")) as [number | null];
    return code ?? 1;
  },
};

const outcome = await runInstall(deps, spec);
process.exitCode = outcome.installed ? 0 : 2;
