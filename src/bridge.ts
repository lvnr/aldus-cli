import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";

import {
  type AldusApiClient,
  AldusApiError,
  CLI_USER_AGENT,
  MULTIPART_THRESHOLD_BYTES,
  type RunnerFilesAnswer,
  type RunnerFilesAsk,
  type RunnerWrite,
  type UploadTarget,
} from "./api.js";

/*
 * The local machine server's file bridge.
 *
 * The machine server reads and writes Aldus's file store through
 * `http://<R2_INTERNAL_URL>/o/<key>`. In the cloud a Worker answers that; here this small
 * HTTP server on 127.0.0.1 does, with the same answers. It holds no keys to the file store:
 * for each file it asks Aldus's link desk (`/api/cli/runner/files`) for a signed link, then
 * passes the bytes between the machine server and that link. It keeps no bytes itself
 * (the machine server has its own disk cache); a file sent in parts waits on disk only until
 * its last part, because the link desk needs its size.
 */

/** The shared font library the machine server may read, never write. */
const FONT_LIBRARY = "aldus-fonts";
const FILE_KEY = /^ws\/([A-Za-z0-9_-]{1,120})\/([0-9a-f]{64})$/;
/** The most entries one request to the link desk may carry. */
const DESK_MAX_ENTRIES = 200;
/** How long the desk gathers requests before it asks, so one request names several files. */
const DESK_WINDOW_MS = 20;
/** The largest file taken in one PUT (the machine server sends larger ones in parts). */
const MAX_PUT_BYTES = MULTIPART_THRESHOLD_BYTES + 1024 * 1024;
/** The largest file taken in parts. */
const MAX_PARTS_BYTES = 1024 * 1024 * 1024;

type Waiter<T> = { resolve: (value: T) => void; reject: (error: unknown) => void };
export type DeskWrite = { present: boolean; target: UploadTarget | null };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Asks Aldus's link desk for links, a few files per request: what is asked within a short
 * window (the machine server reads up to four files at once) goes in one request.
 */
export class LinkDesk {
  /** How many requests went to the desk. */
  requests = 0;
  private readonly reads = new Map<string, Waiter<string | null>[]>();
  private readonly heads = new Map<string, Waiter<boolean>[]>();
  private readonly writes = new Map<string, { entry: RunnerWrite; waiters: Waiter<DeskWrite>[] }>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly ask: (ask: RunnerFilesAsk) => Promise<RunnerFilesAnswer>;
  private readonly windowMs: number;

  constructor(ask: (ask: RunnerFilesAsk) => Promise<RunnerFilesAnswer>, windowMs = DESK_WINDOW_MS) {
    this.ask = ask;
    this.windowMs = windowMs;
  }

  /** A signed link to read `key`; null when the file store doesn't have it. Always a fresh link. */
  read(key: string): Promise<string | null> {
    return new Promise((resolve, reject) => {
      this.reads.set(key, [...(this.reads.get(key) ?? []), { resolve, reject }]);
      this.schedule();
    });
  }

  /** Whether the file store has `key`. */
  head(key: string): Promise<boolean> {
    return new Promise((resolve, reject) => {
      this.heads.set(key, [...(this.heads.get(key) ?? []), { resolve, reject }]);
      this.schedule();
    });
  }

  /** Where to upload `entry.key`, or that it is already there. */
  write(entry: RunnerWrite): Promise<DeskWrite> {
    return new Promise((resolve, reject) => {
      const held = this.writes.get(entry.key);
      this.writes.set(entry.key, { entry, waiters: [...(held?.waiters ?? []), { resolve, reject }] });
      this.schedule();
    });
  }

  private schedule(): void {
    this.timer ??= setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.windowMs);
  }

  private async flush(): Promise<void> {
    let room = DESK_MAX_ENTRIES;
    const take = <T>(from: Map<string, T>): [string, T][] => {
      const taken = [...from.entries()].slice(0, room);
      for (const [key] of taken) from.delete(key);
      room -= taken.length;
      return taken;
    };
    const reads = take(this.reads);
    const heads = take(this.heads);
    const writes = take(this.writes);

    // What didn't fit goes in the next request.
    if (this.reads.size + this.heads.size + this.writes.size > 0) this.schedule();
    if (reads.length + heads.length + writes.length === 0) return;

    try {
      const answer = await this.askWithRetries({
        ...(reads.length ? { read: reads.map(([key]) => key) } : {}),
        ...(heads.length ? { head: heads.map(([key]) => key) } : {}),
        ...(writes.length ? { write: writes.map(([, held]) => held.entry) } : {}),
      });
      for (const [key, waiters] of reads) {
        const link = answer.read?.[key];
        for (const waiter of waiters) waiter.resolve(typeof link === "string" && link ? link : null);
      }
      for (const [key, waiters] of heads) {
        for (const waiter of waiters) waiter.resolve(answer.head?.[key] === true);
      }
      for (const [key, held] of writes) {
        const found = (answer.write ?? []).find((item) => item.key === key);
        for (const waiter of held.waiters) {
          if (found) waiter.resolve({ present: found.present === true, target: found.target ?? null });
          else waiter.reject(new Error(`Aldus gave no place to upload ${key}.`));
        }
      }
    } catch (error) {
      for (const [, waiters] of [...reads, ...heads]) for (const waiter of waiters) waiter.reject(error);
      for (const [, held] of writes) for (const waiter of held.waiters) waiter.reject(error);
    }
  }

  /** One request to the desk, tried again after a dropped connection or a server error. */
  private async askWithRetries(ask: RunnerFilesAsk): Promise<RunnerFilesAnswer> {
    for (let attempt = 1; ; attempt += 1) {
      this.requests += 1;
      try {
        return await this.ask(ask);
      } catch (error) {
        const again = !(error instanceof AldusApiError) || error.status >= 500 || error.status === 429;
        if (!again || attempt >= 3) throw error;
        await sleep(attempt * 200);
      }
    }
  }
}

type CheckedKey = { ok: true; key: string; workspaceId: string; sha256: string } | { ok: false; status: 400 | 403; error: string };

/** The key a request names, when the machine server of `workspaceId` may use it that way. */
export function checkBridgeKey(method: string, pathname: string, workspaceId: string): CheckedKey {
  if (!pathname.startsWith("/o/")) return { ok: false, status: 400, error: "invalid_path" };

  let key: string;
  try {
    key = decodeURIComponent(pathname.slice(3));
  } catch {
    return { ok: false, status: 400, error: "invalid_encoding" };
  }

  const match = FILE_KEY.exec(key);
  // Anything that isn't a file by its hash (a picture width variant among them) isn't served here.
  if (!match) return { ok: false, status: 403, error: "forbidden_key" };

  const reading = method === "GET" || method === "HEAD";
  if (match[1] === workspaceId || (reading && match[1] === FONT_LIBRARY)) {
    return { ok: true, key, workspaceId: match[1]!, sha256: match[2]! };
  }
  return { ok: false, status: 403, error: "workspace_prefix_mismatch" };
}

class BridgeRefusal extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).byteLength;
    if (total > maxBytes) throw new BridgeRefusal(413, "too_large");
    chunks.push(chunk as Buffer);
  }
  const whole = Buffer.concat(chunks, total);
  return new Uint8Array(whole.buffer, whole.byteOffset, whole.byteLength);
}

type PartsUpload = {
  id: string;
  key: string;
  sha256: string;
  contentType: string;
  parts: Map<number, { file: string; bytes: number }>;
  totalBytes: number;
  inFlightBytes: number;
  activePuts: number;
  finishing: boolean;
  aborted: boolean;
};

const MAX_BATCH_HEAD = 500;
const MAX_PART_NUMBER = 10_000;

async function writeChunkSafe(out: ReturnType<typeof createWriteStream>, data: Buffer): Promise<void> {
  if (out.write(data)) return;
  await new Promise<void>((resolve, reject) => {
    const onDrain = () => {
      out.off("error", onError);
      resolve();
    };
    const onError = (err: Error) => {
      out.off("drain", onDrain);
      reject(err);
    };
    out.once("drain", onDrain);
    out.once("error", onError);
  });
}

export type BridgeOptions = {
  workspaceId: string;
  desk: LinkDesk;
  /** Uploads with the tool's own upload code (single PUT, or in parts). */
  api: AldusApiClient;
  fetch?: typeof fetch;
  /** Where a file sent in parts waits for its last part. */
  spoolDir: string;
};

export type Bridge = {
  /** `http://127.0.0.1:<port>`: what the machine server takes as `R2_INTERNAL_URL`. */
  url: string;
  port: number;
  close(): Promise<void>;
};

/** Starts the bridge on 127.0.0.1, on a free port. */
export async function startBridge(options: BridgeOptions): Promise<Bridge> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const uploads = new Map<string, PartsUpload>();
  let port = 0;

  /** Sends bytes to the file store at the place the link desk names, unless they are already there. */
  const store = async (key: string, source: Uint8Array | { filePath: string; bytes: number }, bytes: number, contentType: string): Promise<void> => {
    const place = await options.desk.write({ key, bytes, contentType });
    if (place.present) return;
    if (!place.target) throw new BridgeRefusal(502, "no_upload_target");
    if ("held" in place.target) return;
    await options.api.uploadBlob(place.target, source, contentType);
  };

  const get = async (req: IncomingMessage, res: ServerResponse, key: string): Promise<void> => {
    const gone = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) gone.abort();
    });
    const range = typeof req.headers.range === "string" ? req.headers.range : null;
    let upstream: Response | null = null;

    // A signed link ends after a while: one that is refused is asked for again, once.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const link = await options.desk.read(key);
      if (!link) return sendJson(res, 404, { error: "not_found" });
      upstream = await fetchImpl(link, {
        headers: { "user-agent": CLI_USER_AGENT, ...(range ? { range } : {}) },
        signal: gone.signal,
      });
      if (upstream.status !== 401 && upstream.status !== 403) break;
      await upstream.body?.cancel().catch(() => undefined);
    }

    if (!upstream || upstream.status === 404) return sendJson(res, 404, { error: "not_found" });
    if (!upstream.ok) {
      await upstream.body?.cancel().catch(() => undefined);
      return sendJson(res, 502, { error: `file_store_answered_${upstream.status}` });
    }

    const headers: Record<string, string> = {
      "content-type": upstream.headers.get("content-type") ?? "application/octet-stream",
      "accept-ranges": "bytes",
    };
    for (const name of ["content-length", "content-range", "etag"]) {
      const value = upstream.headers.get(name);
      // A length is only true of bytes passed on as they are (fetch may have unpacked them).
      if (value && !(name === "content-length" && upstream.headers.get("content-encoding"))) headers[name] = value;
    }
    res.writeHead(upstream.status === 206 ? 206 : 200, headers);
    if (!upstream.body) {
      res.end();
      return;
    }
    await pipeline(Readable.fromWeb(upstream.body as unknown as import("node:stream/web").ReadableStream), res);
  };

  const put = async (req: IncomingMessage, res: ServerResponse, checked: Extract<CheckedKey, { ok: true }>): Promise<void> => {
    const contentType = String(req.headers["content-type"] ?? "") || "application/octet-stream";
    const declared = String(req.headers["x-aldus-sha256"] ?? "").trim().toLowerCase();
    if (declared && declared !== checked.sha256) return sendJson(res, 400, { error: "sha256_key_mismatch" });

    const body = await readBody(req, MAX_PUT_BYTES);
    if (createHash("sha256").update(body).digest("hex") !== checked.sha256) return sendJson(res, 400, { error: "wrong_bytes" });

    await store(checked.key, body, body.byteLength, contentType);
    sendJson(res, 200, { key: checked.key, size: body.byteLength, etag: checked.sha256 });
  };

  const cleanupUpload = async (upload: PartsUpload): Promise<void> => {
    const files = [...upload.parts.values()].map((p) => p.file);
    upload.parts.clear();
    upload.totalBytes = 0;
    await Promise.all(files.map((file) => rm(file, { force: true }).catch(() => undefined)));
  };

  const parts = async (req: IncomingMessage, res: ServerResponse, url: URL, checked: Extract<CheckedKey, { ok: true }>): Promise<void> => {
    const uploadId = url.searchParams.get("u");

    if (!uploadId) {
      if (req.method !== "POST") return sendJson(res, 405, { error: "method_not_allowed" });
      await readBody(req, 1024 * 1024);
      const id = randomBytes(12).toString("hex");
      await mkdir(options.spoolDir, { recursive: true });
      uploads.set(id, {
        id,
        key: checked.key,
        sha256: checked.sha256,
        contentType: String(req.headers["content-type"] ?? "") || "application/octet-stream",
        parts: new Map(),
        totalBytes: 0,
        inFlightBytes: 0,
        activePuts: 0,
        finishing: false,
        aborted: false,
      });
      return sendJson(res, 200, { key: checked.key, uploadId: id });
    }

    const upload = uploads.get(uploadId);
    if (!upload || upload.key !== checked.key) return sendJson(res, 404, { error: "no_such_upload" });

    if (req.method === "DELETE") {
      upload.aborted = true;
      uploads.delete(uploadId);
      if (upload.activePuts === 0) await cleanupUpload(upload);
      return sendJson(res, 200, { key: checked.key, aborted: true });
    }

    if (upload.finishing || upload.aborted) return sendJson(res, 409, { error: "upload_busy" });

    if (req.method === "PUT") {
      const partNumber = Number(url.searchParams.get("p"));
      if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > MAX_PART_NUMBER) {
        return sendJson(res, 400, { error: "invalid_part_number" });
      }

      const nonce = randomBytes(4).toString("hex");
      const partFile = path.join(options.spoolDir, `${upload.id}.p${partNumber}.${nonce}.part`);
      const out = createWriteStream(partFile, { flags: "w" });
      let streamError: Error | null = null;
      out.on("error", (err) => {
        streamError = err;
      });

      upload.activePuts += 1;
      let size = 0;
      let keepFile = false;
      try {
        for await (const chunk of req) {
          if (streamError) throw streamError;
          if (upload.aborted || upload.finishing) throw new BridgeRefusal(409, "upload_busy");
          const data = chunk as Buffer;
          size += data.byteLength;
          upload.inFlightBytes += data.byteLength;
          if (upload.totalBytes + upload.inFlightBytes > MAX_PARTS_BYTES) throw new BridgeRefusal(413, "too_large");
          await writeChunkSafe(out, data);
        }
        out.end();
        await finished(out);
        if (streamError) throw streamError;
        if (upload.aborted || upload.finishing) throw new BridgeRefusal(409, "upload_busy");

        const previous = upload.parts.get(partNumber);
        upload.totalBytes += size - (previous?.bytes ?? 0);
        upload.parts.set(partNumber, { file: partFile, bytes: size });
        keepFile = true;
        if (previous) await rm(previous.file, { force: true }).catch(() => undefined);
        return sendJson(res, 200, { partNumber, etag: `${partNumber}-${size}` });
      } finally {
        upload.inFlightBytes -= size;
        upload.activePuts -= 1;
        if (!keepFile) {
          if (!out.destroyed) out.destroy();
          await rm(partFile, { force: true }).catch(() => undefined);
        }
        if (upload.aborted && upload.activePuts === 0) {
          await cleanupUpload(upload);
        }
      }
    }

    if (req.method === "POST") {
      if (upload.activePuts > 0) return sendJson(res, 409, { error: "upload_busy" });
      upload.finishing = true;
      let said: { parts?: unknown } | null = null;
      try {
        said = JSON.parse(new TextDecoder().decode(await readBody(req, 4 * 1024 * 1024)) || "null") as { parts?: unknown } | null;
      } catch (error) {
        upload.finishing = false;
        if (error instanceof BridgeRefusal) throw error;
      }
      if (!Array.isArray(said?.parts) || said.parts.length === 0) {
        upload.finishing = false;
        return sendJson(res, 400, { error: "missing_parts" });
      }

      const seenNumbers = new Set<number>();
      for (const entry of said.parts) {
        const n = entry && typeof entry === "object" && "partNumber" in entry ? Number((entry as { partNumber: unknown }).partNumber) : Number.NaN;
        if (!Number.isInteger(n) || n < 1 || seenNumbers.has(n) || !upload.parts.has(n)) {
          upload.finishing = false;
          return sendJson(res, 400, { error: "missing_parts" });
        }
        seenNumbers.add(n);
      }
      const orderedNumbers = [...seenNumbers].sort((a, b) => a - b);

      uploads.delete(uploadId);
      const assembledFile = path.join(options.spoolDir, `${upload.id}.assembled`);
      try {
        const hash = createHash("sha256");
        let total = 0;
        const out = createWriteStream(assembledFile, { flags: "w" });
        let streamError: Error | null = null;
        out.on("error", (err) => {
          streamError = err;
        });
        try {
          for (const partNumber of orderedNumbers) {
            const part = upload.parts.get(partNumber)!;
            for await (const chunk of createReadStream(part.file)) {
              if (streamError) throw streamError;
              const buf = chunk as Buffer;
              total += buf.byteLength;
              if (total > MAX_PARTS_BYTES) throw new BridgeRefusal(413, "too_large");
              hash.update(buf);
              await writeChunkSafe(out, buf);
            }
          }
          out.end();
          await finished(out);
          if (streamError) throw streamError;
        } catch (error) {
          if (!out.destroyed) out.destroy();
          throw error;
        }

        if (hash.digest("hex") !== upload.sha256) {
          await rm(assembledFile, { force: true }).catch(() => undefined);
          await cleanupUpload(upload);
          return sendJson(res, 400, { error: "wrong_bytes" });
        }
        await store(upload.key, { filePath: assembledFile, bytes: total }, total, upload.contentType);
        await rm(assembledFile, { force: true }).catch(() => undefined);
        await cleanupUpload(upload);
        return sendJson(res, 200, { key: upload.key, size: total, etag: upload.sha256 });
      } finally {
        await rm(assembledFile, { force: true }).catch(() => undefined);
        await cleanupUpload(upload);
      }
    }

    return sendJson(res, 405, { error: "method_not_allowed" });
  };

  const batchHead = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let body: { keys?: unknown } | null = null;
    try {
      body = JSON.parse(new TextDecoder().decode(await readBody(req, 1024 * 1024)) || "null") as { keys?: unknown } | null;
    } catch (error) {
      if (error instanceof BridgeRefusal) throw error;
    }
    if (!Array.isArray(body?.keys) || body.keys.length > MAX_BATCH_HEAD || !body.keys.every((k): k is string => typeof k === "string")) {
      return sendJson(res, 400, { error: "invalid_keys" });
    }

    for (const key of body.keys) {
      const checked = checkBridgeKey("HEAD", `/o/${key.split("/").map(encodeURIComponent).join("/")}`, options.workspaceId);
      if (!checked.ok) return sendJson(res, checked.status, { error: checked.error });
    }

    const unique = [...new Set(body.keys)];
    const entries = await Promise.all(unique.map(async (key) => [key, await options.desk.head(key)] as const));
    // Wire contract matches cloud `r2-bridge.ts`: `{ present: string[] }`.
    return sendJson(res, 200, { present: entries.filter(([, ok]) => ok).map(([key]) => key) });
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    // Only the machine server on this computer speaks to the bridge: never a web page (which names its own host, or its origin).
    if (req.headers.host !== `127.0.0.1:${port}` || req.headers.origin !== undefined) return sendJson(res, 403, { error: "forbidden_caller" });

    if (method === "POST" && url.pathname === "/o" && url.searchParams.get("m") === "head") {
      return batchHead(req, res);
    }

    const checked = checkBridgeKey(method, url.pathname, options.workspaceId);
    if (!checked.ok) return sendJson(res, checked.status, { error: checked.error });

    if (url.searchParams.get("m") === "parts") return parts(req, res, url, checked);

    if (method === "HEAD") {
      const there = await options.desk.head(checked.key);
      res.writeHead(there ? 200 : 404, there ? { "content-type": "application/octet-stream" } : {});
      res.end();
      return;
    }
    if (method === "GET") return get(req, res, checked.key);
    if (method === "PUT") return put(req, res, checked);
    return sendJson(res, 405, { error: "method_not_allowed" });
  };

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof BridgeRefusal) return sendJson(res, error.status, { error: error.code });
      // The link desk or the file store couldn't be reached, or refused: the machine server reads this as its bridge failing.
      const status = error instanceof AldusApiError && (error.status === 403 || error.status === 404) ? error.status : 502;
      sendJson(res, status, { error: error instanceof Error ? error.message.slice(0, 300) : String(error) });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      for (const upload of uploads.values()) await cleanupUpload(upload);
      uploads.clear();
    },
  };
}
