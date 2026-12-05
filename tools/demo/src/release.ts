import type { EventRecord, StoredEvent } from "@trustlab/contracts";

/** The stream a package maintainer publishes releases to. */
export const PACKAGE_STREAM = "packages";

/** A release found in a maintainer's stream. */
export interface Release {
  seq: number;
  name: string;
  version: string;
  /** The tarball's checksum as published, such as `sha256:<hex>`. */
  checksum: string;
  /** Whether a later signed withdrawal names this release. */
  withdrawn: boolean;
}

/**
 * Split `name@version`.
 *
 * @param spec - Such as `safe-merge@1.0.1`.
 * @returns The name and version.
 * @throws RangeError if either part is missing.
 */
export function parseSpec(spec: string): { name: string; version: string } {
  const at = spec.lastIndexOf("@");
  const name = spec.slice(0, at);
  const version = spec.slice(at + 1);
  if (at <= 0 || version === "") {
    throw new RangeError(`expected name@version, got "${spec}"`);
  }
  return { name, version };
}

/**
 * Find the release of `name` at `version` in a stream's events, as a fresh
 * consumer rebuilt them. If several events release it, the latest counts, and
 * it is withdrawn if a later `withdraw` event names its seq.
 *
 * @param events - The stream's events, from a verified snapshot.
 * @param name - The package name.
 * @param version - The version.
 * @returns The release, or `undefined` if the stream has none.
 */
export function findRelease(
  events: readonly StoredEvent[],
  name: string,
  version: string,
): Release | undefined {
  const records = events.map((event) => ({
    seq: event.seq,
    record: event.record as EventRecord,
  }));
  const found = records
    .filter(
      ({ record }) =>
        record.kind === "release" &&
        record.payload.name === name &&
        record.payload.version === version,
    )
    .at(-1);
  if (found === undefined) return undefined;
  const withdrawn = records.some(
    ({ record }) => record.kind === "withdraw" && record.refSeq === found.seq,
  );
  return {
    seq: found.seq,
    name,
    version,
    checksum: found.record.payload.checksum,
    withdrawn,
  };
}
