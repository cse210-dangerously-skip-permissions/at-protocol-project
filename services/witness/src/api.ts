import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import {
  type CheckpointsResponse,
  isDid,
  isStreamName,
  log,
  type WitnessCheckpoint,
} from "@trustlab/contracts";

/** The port the witness API listens on when `WITNESS_PORT` is not set. */
export const DEFAULT_WITNESS_PORT = 2590;

/** Where the API reads checkpoints. `CheckpointStore` fits this. */
export interface CheckpointReader {
  /**
   * Every checkpoint of one stream, newest first.
   *
   * @param did - Publisher DID.
   * @param stream - Stream name.
   * @returns The checkpoints, or an empty list.
   */
  list(did: string, stream: string): WitnessCheckpoint[];
}

/** What `startWitnessApi` needs. */
export interface WitnessApiOptions {
  /** Where the checkpoints are read from. */
  store: CheckpointReader;
  /** The port to listen on. `0` picks a free one. Defaults to `witnessPort()`. */
  port?: number;
  /** The interface to listen on. Defaults to `127.0.0.1`. */
  host?: string;
}

/** A running witness API. */
export interface RunningWitnessApi {
  /** The base URL, such as `http://127.0.0.1:2590`. */
  url: string;
  /** Stop listening and close open connections. */
  close(): Promise<void>;
}

/** A status and the JSON body to answer with. */
export interface ApiReply {
  status: number;
  body: CheckpointsResponse | { error: string; message: string };
  /** Extra headers, such as `Allow` on a 405. */
  headers?: Record<string, string>;
}

/**
 * The port from `WITNESS_PORT`, or `DEFAULT_WITNESS_PORT` when it is unset.
 *
 * @param env - The environment to read. Defaults to `process.env`.
 * @returns The port.
 * @throws RangeError if `WITNESS_PORT` is not an integer from 0 to 65535.
 */
export function witnessPort(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.WITNESS_PORT;
  if (raw === undefined || raw === "") return DEFAULT_WITNESS_PORT;
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || port > 65_535) {
    throw new RangeError(
      `WITNESS_PORT must be an integer from 0 to 65535: ${JSON.stringify(raw)}`,
    );
  }
  return port;
}

/**
 * Answer one request. The API is read-only and has one route,
 * `GET /checkpoints?did=&stream=`, which returns every checkpoint of that
 * stream, newest first, with its proof. An unknown stream is an empty list.
 *
 * `did` and `stream` must each appear once and be valid (`isDid`,
 * `isStreamName`), or the answer is 400. A `did:key` is a valid DID, so the
 * S0 witness source's checkpoints are served the same way as AT's.
 *
 * @param store - Where the checkpoints are read from.
 * @param method - The HTTP method.
 * @param target - The request target, such as `/checkpoints?did=...`.
 * @returns The reply.
 */
export function answer(
  store: CheckpointReader,
  method: string,
  target: string,
): ApiReply {
  // Only the path and query of the target are read; the base is a stand-in.
  const url = new URL(target, "http://witness.invalid");
  if (url.pathname !== "/checkpoints") {
    return error(404, "NotFound", `no route ${url.pathname}`);
  }
  if (method !== "GET" && method !== "HEAD") {
    return {
      ...error(405, "MethodNotAllowed", `${method} is not allowed`),
      headers: { Allow: "GET, HEAD" },
    };
  }

  const did = url.searchParams.getAll("did");
  const stream = url.searchParams.getAll("stream");
  if (did.length !== 1 || !isDid(did[0] as string)) {
    return error(400, "InvalidRequest", "did must be given once, as a DID");
  }
  if (stream.length !== 1 || !isStreamName(stream[0] as string)) {
    return error(
      400,
      "InvalidRequest",
      "stream must be given once, as a stream name",
    );
  }
  return {
    status: 200,
    body: { checkpoints: store.list(did[0] as string, stream[0] as string) },
  };
}

/**
 * Serve the witness's checkpoints over HTTP (#76), with Node's `http`
 * server. There are no write routes and no auth: a checkpoint is evidence
 * anyone can check offline (`verifyCheckpoint`). See `answer` for the route.
 *
 * @param opts - The store, and where to listen.
 * @returns The base URL and a function to stop the server.
 * @throws RangeError if `WITNESS_PORT` is used and is not a valid port.
 * @throws Error if the port can't be listened on, such as when it is taken.
 */
export async function startWitnessApi(
  opts: WitnessApiOptions,
): Promise<RunningWitnessApi> {
  const server = createServer((req, res) => {
    let reply: ApiReply;
    try {
      reply = answer(opts.store, req.method ?? "GET", req.url ?? "/");
    } catch (failure) {
      log("witness", `api: ${inspect(failure)}`, console.error);
      reply = error(500, "InternalServerError", "could not read checkpoints");
    }
    send(res, reply, req.method === "HEAD");
  });
  const host = opts.host ?? "127.0.0.1";
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? witnessPort(), host, resolve);
  });
  const { port } = server.address() as AddressInfo;

  let closed: Promise<void> | undefined;
  return {
    url: `http://${host}:${port}`,
    // Closing twice returns the first call's promise.
    close: () =>
      (closed ??= new Promise<void>((resolve, reject) => {
        server.close((failure) => (failure ? reject(failure) : resolve()));
        server.closeAllConnections();
      })),
  };
}

/**
 * Build an error reply.
 *
 * @param status - The HTTP status.
 * @param name - A short error name, such as `InvalidRequest`.
 * @param message - What is wrong.
 * @returns The reply.
 */
function error(status: number, name: string, message: string): ApiReply {
  return { status, body: { error: name, message } };
}

/**
 * Write a reply as JSON.
 *
 * @param res - The response.
 * @param reply - The status, body, and headers.
 * @param headOnly - Send the headers without the body, for `HEAD`.
 */
function send(res: ServerResponse, reply: ApiReply, headOnly: boolean): void {
  const body = JSON.stringify(reply.body);
  res.writeHead(reply.status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...reply.headers,
  });
  res.end(headOnly ? undefined : body);
}
