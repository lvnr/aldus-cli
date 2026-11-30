import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { AldusApiClient, type RunnerFilesAsk } from "./api.js";
import { checkBridgeKey, LinkDesk, startBridge } from "./bridge.js";
import { runCli } from "./commands.js";
import { runnerFilesDir, seedFileCache } from "./file-cache.js";
import { ensureBundle, listRunners, nativesProblem, ownPackageJson, type RunnerEvent, runnerBundleDir } from "./runner.js";
import { wasmCachePath } from "./wasm.js";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKSPACE = "ws_runner_01";
const TOKEN = "tok_runner_test";
const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until<T>(what: () => T | Promise<T>, label: string, ms = 10_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await what();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
    await wait(15);
  }
}

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A stand-in for the machine server bundle: one ES module that answers `/health` and
 * `POST /echo`, and reads and writes files through `R2_INTERNAL_URL` exactly as the real one
 * does (`GET|HEAD|PUT /o/<key>`, and a file in parts), so the bridge and the link desk are used.
 */
const FAKE_BUNDLE = `
import { createServer } from "node:http";
import { appendFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";

const env = process.env;
const R2 = (env.R2_INTERNAL_URL || "").replace(/\\/+$/, "");
const logFile = path.join(env.MACHINE_R2_CACHE_DIR, "..", "fake-machine.log");
const log = (entry) => { try { appendFileSync(logFile, JSON.stringify(entry) + "\\n"); } catch {} };
const at = (key) => R2 + "/o/" + key.split("/").map(encodeURIComponent).join("/");
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function echo(input, req, gone) {
  const out = {
    echo: input.say ?? null,
    workspace: req.headers["x-aldus-workspace"],
    requestId: req.headers["x-aldus-request-id"],
    env: {
      ALDUS_WORKSPACE: env.ALDUS_WORKSPACE, ALDUS_ENV: env.ALDUS_ENV, MACHINE_MATENADAR_WASM: env.MACHINE_MATENADAR_WASM,
      MACHINE_R2_CACHE_DIR: env.MACHINE_R2_CACHE_DIR, MACHINE_WORKER_THREADS: env.MACHINE_WORKER_THREADS,
      ALDUS_NATIVE_FROM: env.ALDUS_NATIVE_FROM, R2_INTERNAL_URL: env.R2_INTERNAL_URL, MACHINE_HOST: env.MACHINE_HOST,
      knowsTheSignIn: Boolean(env.ALDUS_TOKEN),
    },
  };
  if (input.die) process.exit(7);
  if (input.sleepMs) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, input.sleepMs);
      gone.addEventListener("abort", () => { clearTimeout(timer); resolve(); });
    });
  }
  if (gone.aborted) { log({ event: "gone", requestId: out.requestId }); return null; }
  if (input.read) {
    out.read = {};
    await Promise.all(input.read.map(async (key) => {
      const res = await fetch(at(key));
      out.read[key] = res.status === 200 ? Buffer.from(await res.arrayBuffer()).toString("utf8") : res.status;
    }));
  }
  if (input.head) {
    out.head = {};
    for (const key of input.head) out.head[key] = (await fetch(at(key), { method: "HEAD" })).status;
  }
  if (input.write) {
    out.write = {};
    for (const text of input.write) {
      const bytes = Buffer.from(text);
      const key = "ws/" + env.ALDUS_WORKSPACE + "/" + sha(bytes);
      const res = await fetch(at(key), { method: "PUT", headers: { "content-type": "text/plain", "content-length": String(bytes.length), "x-aldus-sha256": sha(bytes) }, body: bytes });
      out.write[key] = res.status;
    }
  }
  if (input.wrong) {
    const key = "ws/" + env.ALDUS_WORKSPACE + "/" + sha(Buffer.from("something else"));
    out.wrong = (await fetch(at(key), { method: "PUT", headers: { "content-type": "text/plain" }, body: Buffer.from(input.wrong) })).status;
  }
  if (input.parts) {
    const whole = Buffer.concat(input.parts.map((part) => Buffer.from(part)));
    const key = "ws/" + env.ALDUS_WORKSPACE + "/" + sha(whole);
    const base = at(key) + "?m=parts";
    const started = await (await fetch(base, { method: "POST", headers: { "content-type": "application/pdf" } })).json();
    const parts = [];
    for (let n = 1; n <= input.parts.length; n += 1) {
      const body = Buffer.from(input.parts[n - 1]);
      const res = await fetch(base + "&u=" + encodeURIComponent(started.uploadId) + "&p=" + n, { method: "PUT", headers: { "content-type": "application/octet-stream", "content-length": String(body.length) }, body });
      parts.push(await res.json());
    }
    const done = await fetch(base + "&u=" + encodeURIComponent(started.uploadId), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ parts }) });
    out.parts = { key, status: done.status, answer: await done.json() };
  }
  if (input.other) out.other = (await fetch(at(input.other))).status;
  return { status: input.status ?? 200, body: input.status && input.status !== 200 ? { error: input.error ?? "refused" } : out };
}

const server = createServer(async (req, res) => {
  const send = (status, body) => { const text = JSON.stringify(body); res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) }); res.end(text); };
  if (req.method === "GET" && req.url === "/health") return send(200, { ok: true });
  if (req.method !== "POST" || req.url !== "/echo") return send(404, { error: "unknown command" });
  const gone = new AbortController();
  res.on("close", () => { if (!res.writableEnded) gone.abort(); });
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  try {
    const answer = await echo(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"), req, gone.signal);
    if (answer && !gone.signal.aborted) send(answer.status, answer.body);
  } catch (error) {
    send(500, { error: String(error && error.message || error) });
  }
});
server.listen(Number(env.PORT), "127.0.0.1", () => log({ event: "started", pid: process.pid }));
process.on("SIGTERM", () => process.exit(0));
`;

type FakeApiOptions = {
  pollWaitMs?: number;
  beatEveryMs?: number;
  idleExitMs?: number;
  commands?: string[];
  /** The first read links answer 403, as a link that has ended does. */
  refuseLinks?: number;
  /** Uploads of files larger than this go in parts. */
  partsOver?: number;
  /** No runner routes at all (an Aldus without runners). */
  withoutRunners?: boolean;
  /** Runners are turned off at this Aldus. */
  runnersOff?: boolean;
};

type Result = { runnerId: string; callId: string; status: number; body: Record<string, unknown> };

/** A real HTTP stand-in for Aldus: `/api/cli/me`, the six runner routes, and the file store behind signed links. */
async function startFakeAldus(options: FakeApiOptions = {}) {
  const bundleSha = sha256(FAKE_BUNDLE);
  const blobs = new Map<string, Buffer>();
  const queue: { id: string; command: string; input: unknown; timeoutMs?: number }[] = [];
  const pollers: (() => void)[] = [];
  const state = {
    hellos: [] as Record<string, unknown>[],
    runnerId: null as string | null,
    nexts: 0,
    beats: [] as { runnerId: string; callId: string | null }[],
    cancels: new Set<string>(),
    results: [] as Result[],
    byes: [] as string[],
    desk: [] as RunnerFilesAsk[],
    bundleDownloads: 0,
    engineDownloads: 0,
    refuseLinks: options.refuseLinks ?? 0,
    failNexts: 0,
    goneNexts: 0,
    multipartUploads: [] as { sha: string; parts: number }[],
    parts: new Map<string, Map<number, Buffer>>(),
    puts: [] as { sha: string; contentType: string }[],
    signed: 0,
  };

  const bodyOf = async (req: IncomingMessage): Promise<Buffer> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  };
  const send = (res: ServerResponse, status: number, body: unknown) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "content-length": Buffer.byteLength(text) });
    res.end(text);
  };

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    const route = url.pathname;
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    // The file store behind signed links: no sign-in, as a signed link needs none.
    if (route.startsWith("/dl/bundle/")) {
      state.bundleDownloads += 1;
      res.writeHead(200, { "content-type": "text/javascript" });
      return void res.end(FAKE_BUNDLE);
    }
    if (route === "/dl/engine.wasm") {
      state.engineDownloads += 1;
      res.writeHead(200, { "content-type": "application/wasm" });
      return void res.end(Buffer.from("not a real engine"));
    }
    if (route.startsWith("/blob/") && method === "GET") {
      if (state.refuseLinks > 0) {
        state.refuseLinks -= 1;
        return send(res, 403, { error: "link ended" });
      }
      const held = blobs.get(route.slice("/blob/".length));
      if (!held) return send(res, 404, { error: "not_found" });
      res.writeHead(200, { "content-type": "text/plain", "content-length": held.byteLength });
      return void res.end(held);
    }
    if (route.startsWith("/put/") && method === "PUT") {
      const bytes = await bodyOf(req);
      const named = route.slice("/put/".length);
      if (sha256(bytes) !== named) return send(res, 400, { error: "wrong_bytes" });
      blobs.set(named, bytes);
      state.puts.push({ sha: named, contentType: String(req.headers["content-type"] ?? "") });
      return send(res, 200, { ok: true });
    }
    if (route.startsWith("/mp/")) {
      const named = route.slice("/mp/".length);
      const uploadId = url.searchParams.get("u");
      if (method === "POST" && !uploadId) {
        state.parts.set(named, new Map());
        return send(res, 200, { uploadId: `up_${named.slice(0, 8)}` });
      }
      const held = state.parts.get(named);
      if (!held) return send(res, 404, { error: "no upload" });
      if (method === "PUT") {
        const n = Number(url.searchParams.get("p"));
        held.set(n, await bodyOf(req));
        return send(res, 200, { etag: `etag-${n}` });
      }
      if (method === "POST") {
        const whole = Buffer.concat([...held.entries()].sort((a, b) => a[0] - b[0]).map(([, bytes]) => bytes));
        if (sha256(whole) !== named) return send(res, 400, { error: "wrong_bytes" });
        blobs.set(named, whole);
        state.multipartUploads.push({ sha: named, parts: held.size });
        return send(res, 200, { ok: true });
      }
      return send(res, 200, { aborted: true });
    }

    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(res, 401, { ok: false, error: "unauthorized", message: "Sign in to Aldus first." });

    if (route === "/api/cli/me" && method === "GET") {
      return send(res, 200, { ok: true, user: { id: "user_runner", name: "Test Author", email: "author@example.test" }, workspaceId: WORKSPACE });
    }
    if (!route.startsWith("/api/cli/runner/") || method !== "POST" || options.withoutRunners) return send(res, 404, { ok: false, error: "not_found", message: "No such route." });

    const said = JSON.parse((await bodyOf(req)).toString("utf8") || "{}") as Record<string, unknown>;
    const gone = () => send(res, 404, { ok: false, error: "runner_gone", message: "This runner has ended." });

    switch (route.slice("/api/cli/runner/".length)) {
      case "hello": {
        if (options.runnersOff) return send(res, 503, { ok: false, error: "runners_off", message: "Running Aldus's work on your computer is turned off for now." });
        state.hellos.push(said);
        state.runnerId = `run_${state.hellos.length}`;
        return send(res, 200, {
          ok: true,
          runnerId: state.runnerId,
          workspaceId: WORKSPACE,
          bundle: { sha256: bundleSha, bytes: Buffer.byteLength(FAKE_BUNDLE), url: `${base}/dl/bundle/${bundleSha}` },
          engine: { revision: "ab".repeat(20), url: `${base}/dl/engine.wasm` },
          commands: options.commands ?? ["echo"],
          pollWaitMs: options.pollWaitMs ?? 120,
          beatEveryMs: options.beatEveryMs ?? 40,
          idleExitMs: options.idleExitMs ?? 60_000,
        });
      }
      case "next": {
        state.nexts += 1;
        if (state.failNexts > 0) {
          state.failNexts -= 1;
          return send(res, 503, { ok: false, error: "busy", message: "Try again." });
        }
        if (state.goneNexts > 0) {
          state.goneNexts -= 1;
          return gone();
        }
        if (said.runnerId !== state.runnerId) return gone();
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, options.pollWaitMs ?? 120);
            pollers.push(() => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
        return send(res, 200, { ok: true, call: queue.shift() ?? null });
      }
      case "beat": {
        state.beats.push({ runnerId: String(said.runnerId), callId: (said.callId as string | null) ?? null });
        if (said.runnerId !== state.runnerId) return gone();
        return send(res, 200, { ok: true, cancel: state.cancels.has(String(said.callId)) });
      }
      case "result": {
        if (said.runnerId !== state.runnerId) return gone();
        if (state.cancels.has(String(said.callId))) return send(res, 409, { ok: false, error: "cancelled", message: "The call was cancelled." });
        state.results.push(said as unknown as Result);
        return send(res, 200, { ok: true });
      }
      case "files": {
        if (said.runnerId !== state.runnerId) return gone();
        const ask = said as RunnerFilesAsk;
        state.desk.push({ ...(ask.read ? { read: ask.read } : {}), ...(ask.head ? { head: ask.head } : {}), ...(ask.write ? { write: ask.write } : {}) });
        const allowed = (key: string) => key.startsWith(`ws/${WORKSPACE}/`) || key.startsWith("ws/aldus-fonts/");
        const named = [...(ask.read ?? []), ...(ask.head ?? []), ...(ask.write ?? []).map((item) => item.key)];
        if (!named.every(allowed)) return send(res, 403, { ok: false, error: "forbidden", message: "Not this workspace's file." });
        const shaOf = (key: string) => key.split("/")[2]!;
        return send(res, 200, {
          ok: true,
          read: Object.fromEntries((ask.read ?? []).map((key) => [key, blobs.has(shaOf(key)) ? `${base}/blob/${shaOf(key)}?sig=${(state.signed += 1)}` : null])),
          head: Object.fromEntries((ask.head ?? []).map((key) => [key, blobs.has(shaOf(key))])),
          write: (ask.write ?? []).map((item) =>
            blobs.has(shaOf(item.key))
              ? { key: item.key, present: true, target: null }
              : {
                  key: item.key,
                  present: false,
                  target:
                    item.bytes > (options.partsOver ?? Number.POSITIVE_INFINITY)
                      ? { method: "PARTS", url: `${base}/mp/${shaOf(item.key)}`, storageId: `r2:${shaOf(item.key)}`, partBytes: 8 }
                      : { method: "PUT", url: `${base}/put/${shaOf(item.key)}`, storageId: `r2:${shaOf(item.key)}`, headers: { "content-type": item.contentType } },
                },
          ),
        });
      }
      case "bye": {
        state.byes.push(String(said.runnerId));
        if (said.runnerId === state.runnerId) state.runnerId = null;
        return send(res, 200, { ok: true });
      }
      default:
        return send(res, 404, { ok: false, error: "not_found", message: "No such route." });
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanups.push(async () => {
    for (const release of pollers.splice(0)) release();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  let calls = 0;
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    state,
    blobs,
    bundleSha,
    /** Puts a file in the store; returns its key. */
    keep(text: string, workspace = WORKSPACE): string {
      const bytes = Buffer.from(text);
      blobs.set(sha256(bytes), bytes);
      return `ws/${workspace}/${sha256(bytes)}`;
    },
    /** Queues a call for the runner; returns its id. */
    call(input: Record<string, unknown>, extra: { command?: string; timeoutMs?: number } = {}): string {
      const id = `call_${(calls += 1)}`;
      queue.push({ id, command: extra.command ?? "echo", input, ...(extra.timeoutMs ? { timeoutMs: extra.timeoutMs } : {}) });
      for (const release of pollers.splice(0)) release();
      return id;
    },
    result: (callId: string) => until(() => state.results.find((item) => item.callId === callId), `the result of ${callId}`),
  };
}

type Aldus = Awaited<ReturnType<typeof startFakeAldus>>;

/** A folder that stands for this package's own, holding stand-ins for the two native packages. */
async function fakeNatives(): Promise<string> {
  const dir = await tempDir("aldus-natives-");
  for (const name of ["sharp", "@resvg/resvg-js"]) {
    const at = path.join(dir, "node_modules", ...name.split("/"));
    await mkdir(at, { recursive: true });
    await writeFile(path.join(at, "package.json"), JSON.stringify({ name, version: "0.0.0", main: "index.js" }));
    await writeFile(path.join(at, "index.js"), "module.exports = {};\n");
  }
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "stand-in", version: "0.0.0" }));
  return path.join(dir, "package.json");
}

async function runnerEnv(aldus: Aldus, extra: NodeJS.ProcessEnv = {}): Promise<NodeJS.ProcessEnv & { ALDUS_HOME: string }> {
  return {
    ALDUS_HOME: await tempDir("aldus-runner-home-"),
    ALDUS_TOKEN: TOKEN,
    ALDUS_API_URL: aldus.url,
    ALDUS_RUNNER_NATIVE_FROM: await fakeNatives(),
    PATH: process.env.PATH,
    ...extra,
  };
}

/** `aldus runner --json` in this process, stopped with `stop()`; its events as they come. */
function startRunner(env: NodeJS.ProcessEnv, args: string[] = []) {
  const controller = new AbortController();
  const events: RunnerEvent[] = [];
  let stderr = "";
  let rest = "";
  const done = runCli(["runner", "--json", ...args], {
    cwd: env.ALDUS_HOME,
    env,
    signal: controller.signal,
    sleep: (ms) => wait(Math.min(ms, 30)),
    stdout: (chunk) => {
      rest += chunk;
      const lines = rest.split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) events.push(JSON.parse(line) as RunnerEvent);
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  });
  cleanups.push(async () => {
    controller.abort();
    await done.catch(() => undefined);
  });
  const event = <K extends RunnerEvent["event"]>(kind: K, match: (found: Extract<RunnerEvent, { event: K }>) => boolean = () => true) =>
    until(() => events.find((item): item is Extract<RunnerEvent, { event: K }> => item.event === kind && match(item as Extract<RunnerEvent, { event: K }>)), `the runner's "${kind}"`);
  return {
    events,
    done,
    event,
    stop: async () => {
      controller.abort();
      return done;
    },
    stderr: () => stderr,
  };
}

const machineLog = async (home: string): Promise<{ event: string; pid?: number; requestId?: string }[]> =>
  (await readFile(path.join(home, "cache", "fake-machine.log"), "utf8").catch(() => ""))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { event: string });

describe("aldus runner", () => {
  it("says hello, makes ready, carries out a call through the local server and its bridge, and says bye", async () => {
    const aldus = await startFakeAldus({ refuseLinks: 1, partsOver: 20 });
    const env = await runnerEnv(aldus);
    const first = aldus.keep("the first picture");
    const second = aldus.keep("the second picture");
    const face = aldus.keep("a font of the library", "aldus-fonts");
    const absent = `ws/${WORKSPACE}/${"0".repeat(64)}`;
    const callId = aldus.call({
      say: "hello",
      read: [first, second, face, absent],
      head: [first, absent],
      write: ["a page picture", "the first picture"],
      wrong: "bytes that are not the ones the key names",
      parts: ["0123456789abcdef", "ghijklmnopqrstuv", "wxyz"],
      other: `ws/someone_else/${"1".repeat(64)}`,
    });

    const runner = startRunner(env, ["--once"]);
    expect(await runner.done).toBe(0);

    const ready = runner.events.find((item) => item.event === "ready");
    expect(ready).toMatchObject({ runnerId: "run_1", workspaceId: WORKSPACE, who: "Test Author", commands: 1 });
    expect(aldus.state.hellos).toHaveLength(1);
    expect(aldus.state.hellos[0]).toMatchObject({ platform: `${process.platform}-${process.arch}`, node: process.version });
    expect(String(aldus.state.hellos[0]!.name).length).toBeGreaterThan(0);

    const result = await aldus.result(callId);
    expect(result.status).toBe(200);
    const body = result.body as {
      echo: string; workspace: string; requestId: string; env: Record<string, unknown>;
      read: Record<string, unknown>; head: Record<string, number>; write: Record<string, number>; wrong: number;
      parts: { key: string; status: number; answer: { size: number } }; other: number;
    };
    expect(body).toMatchObject({ echo: "hello", workspace: WORKSPACE, requestId: callId });

    // The local server was started as the contract says, and is told nothing of the sign-in.
    const bundlePath = path.join(runnerBundleDir(env), `${aldus.bundleSha}.mjs`);
    expect(existsSync(bundlePath)).toBe(true);
    expect(body.env).toEqual({
      ALDUS_WORKSPACE: WORKSPACE,
      ALDUS_ENV: "production",
      MACHINE_MATENADAR_WASM: wasmCachePath("ab".repeat(20), env),
      MACHINE_R2_CACHE_DIR: runnerFilesDir(env),
      MACHINE_WORKER_THREADS: "1",
      ALDUS_NATIVE_FROM: env.ALDUS_RUNNER_NATIVE_FROM,
      R2_INTERNAL_URL: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
      MACHINE_HOST: "127.0.0.1",
      knowsTheSignIn: false,
    });
    expect(aldus.state.engineDownloads).toBe(1);

    // Reads: through signed links (the first, refused as a link that has ended, asked for again), a missing file a 404.
    expect(body.read).toEqual({ [first]: "the first picture", [second]: "the second picture", [face]: "a font of the library", [absent]: 404 });
    expect(body.head).toEqual({ [first]: 200, [absent]: 404 });
    // Several files asked for at once went to the link desk together.
    expect(aldus.state.desk.some((ask) => (ask.read?.length ?? 0) >= 3)).toBe(true);

    // Writes: a new file is uploaded, one the store already has is not sent again, wrong bytes are refused.
    const made = `ws/${WORKSPACE}/${sha256("a page picture")}`;
    expect(body.write).toEqual({ [made]: 200, [first]: 200 });
    expect(aldus.blobs.get(sha256("a page picture"))?.toString()).toBe("a page picture");
    expect(aldus.state.puts).toEqual([{ sha: sha256("a page picture"), contentType: "text/plain" }]);
    expect(body.wrong).toBe(400);

    // A file sent in parts is checked whole and uploaded with the tool's own multipart upload.
    const whole = "0123456789abcdefghijklmnopqrstuvwxyz";
    expect(body.parts).toMatchObject({ key: `ws/${WORKSPACE}/${sha256(whole)}`, status: 200, answer: { size: whole.length } });
    expect(aldus.blobs.get(sha256(whole))?.toString()).toBe(whole);
    expect(aldus.state.multipartUploads).toEqual([{ sha: sha256(whole), parts: Math.ceil(whole.length / 8) }]);

    // Another workspace's file is refused by the bridge itself, never asked of Aldus.
    expect(body.other).toBe(403);
    expect(JSON.stringify(aldus.state.desk)).not.toContain("someone_else");

    expect(runner.events.find((item) => item.event === "call")).toMatchObject({ id: callId, command: "echo", outcome: "done", status: 200 });
    expect(runner.events.at(-1)).toMatchObject({ event: "stopped", reason: "once", calls: 1 });
    expect(aldus.state.byes).toEqual(["run_1"]);
    expect(await listRunners(env)).toEqual([]);
    // Nothing waits on disk after a file sent in parts.
    expect(await readdir(path.join(runnerBundleDir(env), "parts")).catch(() => [])).toEqual([]);

    // A second start reuses the program and the engine it already has.
    const again = startRunner(env, ["--once"]);
    expect(await again.done).toBe(0);
    expect(aldus.state.bundleDownloads).toBe(1);
    expect(aldus.state.engineDownloads).toBe(1);
  });

  it("sends beats while a call runs, and stops the call without an answer when Aldus cancels it", async () => {
    const aldus = await startFakeAldus();
    const env = await runnerEnv(aldus);
    const runner = startRunner(env);
    await runner.event("ready");

    const slow = aldus.call({ sleepMs: 20_000 });
    await until(() => aldus.state.beats.filter((beat) => beat.callId === slow).length >= 2, "two beats");
    aldus.state.cancels.add(slow);

    expect(await runner.event("call", (item) => item.id === slow)).toMatchObject({ outcome: "stopped", status: null });
    // The local request was closed, which is what stops the command.
    await until(async () => (await machineLog(env.ALDUS_HOME)).some((entry) => entry.event === "gone" && entry.requestId === slow), "the command to be stopped");
    expect(aldus.state.results).toEqual([]);

    // The runner goes on: the next call is answered, and two calls run side by side.
    const [one, two] = [aldus.call({ say: "one", sleepMs: 150 }), aldus.call({ say: "two", sleepMs: 150 })];
    const began = Date.now();
    expect((await aldus.result(one)).body).toMatchObject({ echo: "one" });
    expect((await aldus.result(two)).body).toMatchObject({ echo: "two" });
    expect(Date.now() - began).toBeLessThan(2_000);

    // What the engine refuses goes back as it is; a call past its own limit is stopped and said so.
    const refused = aldus.call({ status: 422, error: "The design names no pages." });
    expect(await aldus.result(refused)).toMatchObject({ status: 422, body: { error: "The design names no pages." } });
    const late = aldus.call({ sleepMs: 20_000 }, { timeoutMs: 80 });
    expect(await aldus.result(late)).toMatchObject({ status: 504, body: { error: expect.stringContaining("took too long") } });

    expect(await runner.stop()).toBe(0);
    expect(aldus.state.byes).toEqual(["run_1"]);
  });

  it("refuses a command Aldus didn't list, and answers 599 when the local server dies, then starts it again", async () => {
    const aldus = await startFakeAldus();
    const env = await runnerEnv(aldus);
    const runner = startRunner(env);
    await runner.event("ready");

    const unknown = aldus.call({ say: "x" }, { command: "epubcheck" });
    expect(await aldus.result(unknown)).toMatchObject({ status: 599, body: { error: expect.stringContaining('does not carry out "epubcheck"') } });
    expect(await runner.event("call", (item) => item.id === unknown)).toMatchObject({ outcome: "refused" });

    const fatal = aldus.call({ die: true });
    expect(await aldus.result(fatal)).toMatchObject({ status: 599, body: { error: expect.stringContaining("could not be carried out") } });
    expect(await runner.event("problem", (item) => /stopped unexpectedly/.test(item.message))).toBeTruthy();

    // The local server is started again, and the next call is carried out.
    const after = aldus.call({ say: "still here" });
    expect(await aldus.result(after)).toMatchObject({ status: 200, body: { echo: "still here" } });
    expect((await machineLog(env.ALDUS_HOME)).filter((entry) => entry.event === "started")).toHaveLength(2);

    // A stop while a call runs answers it at once, so Aldus's own machine takes it.
    const running = aldus.call({ sleepMs: 20_000 });
    await until(() => aldus.state.beats.some((beat) => beat.callId === running), "the call to be under way");
    expect(await runner.stop()).toBe(0);
    expect(await aldus.result(running)).toMatchObject({ status: 599, body: { error: expect.stringContaining("was stopped") } });
  });

  it("says hello again when Aldus no longer knows it, and keeps trying while Aldus can't be reached", async () => {
    const aldus = await startFakeAldus();
    const env = await runnerEnv(aldus);
    const runner = startRunner(env);
    await runner.event("ready");

    aldus.state.goneNexts = 1;
    await until(() => aldus.state.hellos.length === 2, "a second hello");
    const first = aldus.call({ say: "after hello" });
    expect(await aldus.result(first)).toMatchObject({ runnerId: "run_2", status: 200 });
    // The same program and local server go on serving: nothing was downloaded or started twice.
    expect(aldus.state.bundleDownloads).toBe(1);
    expect((await machineLog(env.ALDUS_HOME)).filter((entry) => entry.event === "started")).toHaveLength(1);

    aldus.state.failNexts = 3;
    await runner.event("problem", (item) => /Can't reach Aldus/.test(item.message));
    const second = aldus.call({ say: "back" });
    expect(await aldus.result(second)).toMatchObject({ status: 200, body: { echo: "back" } });
    expect(runner.events.some((item) => item.event === "note" && /Back in touch/.test(item.message))).toBe(true);

    expect(await runner.stop()).toBe(0);
    expect(aldus.state.byes).toEqual(["run_2"]);
  });

  it("leaves after idleExitMs with no call", async () => {
    const aldus = await startFakeAldus({ idleExitMs: 300, pollWaitMs: 60 });
    const env = await runnerEnv(aldus);
    const runner = startRunner(env);
    expect(await runner.done).toBe(0);
    expect(runner.events.at(-1)).toMatchObject({ event: "stopped", reason: "idle" });
    expect(aldus.state.nexts).toBeGreaterThanOrEqual(2);
    expect(aldus.state.byes).toEqual(["run_1"]);
  });

  it("leaves the work to Aldus's own machine when the native packages can't be loaded", async () => {
    const aldus = await startFakeAldus();
    const empty = await tempDir("aldus-no-natives-");
    await writeFile(path.join(empty, "package.json"), "{}");
    const env = await runnerEnv(aldus, { ALDUS_RUNNER_NATIVE_FROM: path.join(empty, "package.json") });

    let stdout = "";
    let stderr = "";
    const code = await runCli(["runner"], { cwd: empty, env, stdout: (chunk) => (stdout += chunk), stderr: (chunk) => (stderr += chunk) });

    expect(code).toBe(0);
    expect(stderr).toContain("will stay on Aldus's own machine");
    expect(stderr).toContain("npm i -g @askaldus/cli");
    expect(stderr).toContain("npx -y @askaldus/cli@latest");
    expect(stdout).not.toContain("This computer is doing");
    expect(aldus.state.byes).toEqual(["run_1"]);
    expect(aldus.state.nexts).toBe(0);
  });

  it.skipIf(!existsSync(path.join(PKG_ROOT, "node_modules", "sharp")) || !existsSync(path.join(PKG_ROOT, "node_modules", "@resvg", "resvg-js")))(
    "finds sharp and @resvg/resvg-js in this package, where the server program is told to look",
    async () => {
      expect(ownPackageJson()).toBe(path.join(PKG_ROOT, "package.json"));
      expect(await nativesProblem(ownPackageJson())).toBeNull();
      expect(await nativesProblem(path.join(await tempDir("aldus-empty-"), "package.json"))).toMatch(/Cannot find module 'sharp'/);
    },
  );

  it("needs a sign-in, and has nothing to do at an Aldus without runners", async () => {
    const aldus = await startFakeAldus({ withoutRunners: true });
    const env = await runnerEnv(aldus);

    let out = "";
    const io = { stdout: (chunk: string) => void (out += chunk), stderr: (chunk: string) => void (out += chunk) };
    expect(await runCli(["runner"], { cwd: env.ALDUS_HOME, env: { ...env, ALDUS_TOKEN: "" }, ...io })).toBe(1);
    expect(out).toContain("You're not signed in to Aldus: run `aldus login` first");
    expect(out).toContain("On unattended work, carry on without the runner: Aldus's own machine does the work.");

    out = "";
    expect(await runCli(["runner"], { cwd: env.ALDUS_HOME, env: { ...env, ALDUS_TOKEN: "someone else's" }, ...io })).toBe(1);
    expect(out).toContain("Your sign-in to Aldus has ended: run `aldus login` again");
    expect(out).toContain("On unattended work, carry on without the runner: Aldus's own machine does the work.");

    out = "";
    expect(await runCli(["runner"], { cwd: env.ALDUS_HOME, env, ...io })).toBe(0);
    expect(out).toContain("doesn't hand its heavy work to authors' computers yet");
    expect(await listRunners(env)).toEqual([]);

    // Turned off at Aldus: said in Aldus's words, and not tried again.
    const off = await startFakeAldus({ runnersOff: true });
    out = "";
    expect(await runCli(["runner"], { cwd: env.ALDUS_HOME, env: { ...env, ALDUS_API_URL: off.url }, ...io })).toBe(0);
    expect(out).toContain("Running Aldus's work on your computer is turned off for now. There is nothing to do here: Aldus's own machine does the work.");
    expect(off.state.nexts).toBe(0);
  });

  it("runs one runner for a sign-in: a second start says so, and status knows it", async () => {
    const aldus = await startFakeAldus();
    const env = await runnerEnv(aldus);
    const runner = startRunner(env);
    await runner.event("ready");
    const done = aldus.call({ say: "counted" });
    await aldus.result(done);
    await runner.event("call");
    await until(async () => (await listRunners(env))[0]?.calls === 1, "the runner's note of the call");

    let out = "";
    const io = { cwd: env.ALDUS_HOME, env, stdout: (chunk: string) => void (out += chunk), stderr: (chunk: string) => void (out += chunk) };
    expect(await runCli(["runner"], io)).toBe(0);
    expect(out).toContain("A runner is already doing Aldus's heavy work on this computer");
    expect(aldus.state.hellos).toHaveLength(1);

    out = "";
    expect(await runCli(["runner", "--status"], io)).toBe(0);
    expect(out).toMatch(/A runner is doing Aldus's heavy work on this computer \(since .+, 1 call\)\./);

    out = "";
    expect(await runCli(["runner", "--status", "--json"], io)).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ ok: true, running: true, runners: [{ pid: process.pid, apiUrl: aldus.url, workspaceId: WORKSPACE, calls: 1, ready: true }] });

    expect(await runner.stop()).toBe(0);
    out = "";
    expect(await runCli(["runner", "--status"], io)).toBe(0);
    expect(out).toContain("No runner is running on this computer");
  });

  it("is stopped by `aldus runner --stop` from another process: the local server ends and Aldus is told", async () => {
    const aldus = await startFakeAldus();
    const env = await runnerEnv(aldus);
    const child: ChildProcess = spawn(process.execPath, [path.join(PKG_ROOT, "bin", "aldus.mjs"), "runner"], { env, stdio: ["ignore", "pipe", "pipe"] });
    cleanups.push(() => void child.kill("SIGKILL"));
    let said = "";
    child.stdout?.on("data", (chunk: Buffer) => (said += chunk.toString("utf8")));
    child.stderr?.on("data", (chunk: Buffer) => (said += chunk.toString("utf8")));
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));

    await until(() => said.includes("This computer is doing Aldus's heavy work for Test Author. Leave this running; stop it with Ctrl-C."), "the runner's first line", 20_000);
    const [running] = await until(async () => {
      const found = await listRunners(env);
      return found.length > 0 && found[0]!.machinePid ? found : null;
    }, "the runner's note");
    expect(running).toMatchObject({ pid: child.pid, ready: true });

    const callId = aldus.call({ say: "from another process" });
    expect(await aldus.result(callId)).toMatchObject({ status: 200 });
    await until(() => /echo · \d+\.\d s/.test(said), "the call's line");

    let out = "";
    expect(await runCli(["runner", "--stop"], { cwd: env.ALDUS_HOME, env, stdout: (chunk) => (out += chunk) })).toBe(0);
    expect(out).toContain("Stopped the runner on this computer.");
    expect(await exited).toBe(0);
    expect(aldus.state.byes).toEqual(["run_1"]);
    expect(await listRunners(env)).toEqual([]);
    const machinePid = running!.machinePid!;
    await until(() => {
      try {
        process.kill(machinePid, 0);
        return false;
      } catch {
        return true;
      }
    }, "the local server to end");

    out = "";
    expect(await runCli(["runner", "--stop"], { cwd: env.ALDUS_HOME, env, stdout: (chunk) => (out += chunk) })).toBe(0);
    expect(out).toContain("No runner is running on this computer.");
  }, 60_000);
});

describe("the bridge's link desk and keys", () => {
  it("gathers what is asked within its window into one request, and shares an answer among askers", async () => {
    const asks: RunnerFilesAsk[] = [];
    const desk = new LinkDesk(async (ask) => {
      asks.push(ask);
      return {
        read: Object.fromEntries((ask.read ?? []).map((key) => [key, key.endsWith("missing") ? null : `https://files.test/${key}`])),
        head: Object.fromEntries((ask.head ?? []).map((key) => [key, true])),
        write: (ask.write ?? []).map((item) => ({ key: item.key, present: true, target: null })),
      };
    }, 10);

    const answers = await Promise.all([
      desk.read("a"),
      desk.read("b"),
      desk.read("a"),
      desk.read("missing"),
      desk.head("c"),
      desk.write({ key: "d", bytes: 4, contentType: "text/plain" }),
    ]);
    expect(answers).toEqual(["https://files.test/a", "https://files.test/b", "https://files.test/a", null, true, { present: true, target: null }]);
    expect(asks).toEqual([{ read: ["a", "b", "missing"], head: ["c"], write: [{ key: "d", bytes: 4, contentType: "text/plain" }] }]);

    // More than a request may carry goes in the next one.
    const many = await Promise.all(Array.from({ length: 450 }, (_, n) => desk.head(`k${n}`)));
    expect(many.every(Boolean)).toBe(true);
    expect(asks.slice(1).map((ask) => ask.head?.length)).toEqual([200, 200, 50]);
  });

  it("serves only this workspace's files by their hash, and the font library to read", () => {
    const own = `ws/${WORKSPACE}/${"a".repeat(64)}`;
    expect(checkBridgeKey("GET", `/o/${own}`, WORKSPACE)).toMatchObject({ ok: true, key: own, sha256: "a".repeat(64) });
    expect(checkBridgeKey("PUT", `/o/${encodeURIComponent("ws")}/${WORKSPACE}/${"a".repeat(64)}`, WORKSPACE)).toMatchObject({ ok: true });
    expect(checkBridgeKey("HEAD", `/o/ws/aldus-fonts/${"b".repeat(64)}`, WORKSPACE)).toMatchObject({ ok: true });
    expect(checkBridgeKey("PUT", `/o/ws/aldus-fonts/${"b".repeat(64)}`, WORKSPACE)).toMatchObject({ ok: false, status: 403 });
    expect(checkBridgeKey("GET", `/o/ws/other/${"a".repeat(64)}`, WORKSPACE)).toMatchObject({ ok: false, status: 403, error: "workspace_prefix_mismatch" });
    expect(checkBridgeKey("GET", `/o/v/${own}/640.webp`, WORKSPACE)).toMatchObject({ ok: false, status: 403, error: "forbidden_key" });
    expect(checkBridgeKey("GET", `/o/ws/${WORKSPACE}/../${"a".repeat(64)}`, WORKSPACE)).toMatchObject({ ok: false, status: 403 });
    expect(checkBridgeKey("GET", `/x/${own}`, WORKSPACE)).toMatchObject({ ok: false, status: 400, error: "invalid_path" });
    expect(checkBridgeKey("GET", "/o/%E0%A4%A", WORKSPACE)).toMatchObject({ ok: false, status: 400, error: "invalid_encoding" });
  });

  it("answers only the machine server on this computer, never a web page", async () => {
    const asked: RunnerFilesAsk[] = [];
    const desk = new LinkDesk(async (ask) => {
      asked.push(ask);
      return { head: Object.fromEntries((ask.head ?? []).map((key) => [key, true])) };
    }, 1);
    const bridge = await startBridge({ workspaceId: WORKSPACE, desk, api: new AldusApiClient({ apiUrl: "https://aldus.test" }), spoolDir: await tempDir("aldus-spool-") });
    cleanups.push(() => bridge.close());
    const key = `ws/${WORKSPACE}/${"a".repeat(64)}`;

    expect(bridge.url).toBe(`http://127.0.0.1:${bridge.port}`);
    expect((await fetch(`${bridge.url}/o/${key}`, { method: "HEAD" })).status).toBe(200);
    // A page in a browser names where it came from; one that reached this port under another name names that host.
    expect((await fetch(`${bridge.url}/o/${key}`, { method: "HEAD", headers: { origin: "https://elsewhere.example" } })).status).toBe(403);
    expect((await fetch(`http://localhost:${bridge.port}/o/${key}`, { method: "HEAD" }).catch(() => ({ status: 403 }))).status).toBe(403);
    expect(asked).toEqual([{ head: [key] }]);
  });

  it("downloads the server program once, checks its hash, and takes it only over https from an https Aldus", async () => {
    const env = { ALDUS_HOME: await tempDir("aldus-bundle-home-") };
    const program = new TextEncoder().encode("export {};\n");
    let fetched = 0;
    const serve = (bytes: Uint8Array): typeof fetch => async () => {
      fetched += 1;
      return new Response(bytes.slice(), { status: 200 });
    };
    const bundle = { sha256: sha256(program), bytes: program.byteLength, url: "https://files.aldus.test/program" };

    await expect(ensureBundle(bundle, { env, fetch: serve(new TextEncoder().encode("something else")) })).rejects.toThrow(/arrived damaged/);
    await expect(ensureBundle({ ...bundle, url: "http://files.aldus.test/program" }, { env, fetch: serve(program), apiUrl: "https://askaldus.com" })).rejects.toThrow(/isn't secure/);
    await expect(ensureBundle({ ...bundle, sha256: "nothing" }, { env, fetch: serve(program) })).rejects.toThrow(/didn't name the program/);
    expect(fetched).toBe(1);

    const kept = await ensureBundle(bundle, { env, fetch: serve(program), apiUrl: "https://askaldus.com" });
    expect(kept).toBe(path.join(runnerBundleDir(env), `${bundle.sha256}.mjs`));
    expect(await ensureBundle(bundle, { env, fetch: serve(program) })).toBe(kept);
    expect(fetched).toBe(2);
  });

  it("speaks the runner routes as the contract writes them", async () => {
    const seen: { url: string; body: unknown; auth: string | null }[] = [];
    const api = new AldusApiClient({
      apiUrl: "https://aldus.test/",
      token: "tok",
      fetch: async (input, init) => {
        const url = String(input);
        seen.push({ url, body: JSON.parse(String(init?.body ?? "null")), auth: new Headers(init?.headers).get("authorization") });
        if (url.endsWith("/result")) return Response.json({ ok: false, error: "answered" }, { status: 409 });
        return Response.json({ ok: true, call: null, cancel: true });
      },
    });

    await api.runnerHello({ name: "desk", version: "0.3.0", platform: "darwin-arm64", node: "v22.0.0" });
    await api.runnerNext("run_1");
    expect(await api.runnerBeat("run_1", "call_1")).toMatchObject({ cancel: true });
    expect(await api.runnerResult("run_1", "call_1", 200, { pages: 72 })).toBe(false);
    await api.runnerFiles("run_1", { read: ["k"] });
    await api.runnerBye("run_1");

    expect(seen).toEqual([
      { url: "https://aldus.test/api/cli/runner/hello", body: { name: "desk", version: "0.3.0", platform: "darwin-arm64", node: "v22.0.0" }, auth: "Bearer tok" },
      { url: "https://aldus.test/api/cli/runner/next", body: { runnerId: "run_1" }, auth: "Bearer tok" },
      { url: "https://aldus.test/api/cli/runner/beat", body: { runnerId: "run_1", callId: "call_1" }, auth: "Bearer tok" },
      { url: "https://aldus.test/api/cli/runner/result", body: { runnerId: "run_1", callId: "call_1", status: 200, body: { pages: 72 } }, auth: "Bearer tok" },
      { url: "https://aldus.test/api/cli/runner/files", body: { runnerId: "run_1", read: ["k"] }, auth: "Bearer tok" },
      { url: "https://aldus.test/api/cli/runner/bye", body: { runnerId: "run_1" }, auth: "Bearer tok" },
    ]);
  });
});

describe("the runner's file cache", () => {
  it("places a book's files by their hash, skips those already there, and takes only a real workspace", async () => {
    const home = await tempDir("aldus-cache-home-");
    const book = await tempDir("aldus-cache-book-");
    const env = { ALDUS_HOME: home };
    await mkdir(path.join(book, "visuals"), { recursive: true });
    await writeFile(path.join(book, "visuals", "a.png"), "picture a");
    await writeFile(path.join(book, "visuals", "copy-of-a.png"), "picture a");
    await writeFile(path.join(book, "chapter.md"), "# One");
    const files = [
      { path: "visuals/a.png", sha256: sha256("picture a"), bytes: 9 },
      { path: "visuals/copy-of-a.png", sha256: sha256("picture a"), bytes: 9 },
      { path: "chapter.md", sha256: sha256("# One"), bytes: 5 },
      { path: "gone.png", sha256: sha256("gone"), bytes: 4 },
    ];

    expect(await seedFileCache(book, WORKSPACE, files, { env })).toEqual({ placed: 2, present: 0, skipped: 1, removed: 0 });
    const folder = path.join(runnerFilesDir(env), WORKSPACE);
    expect(await readFile(path.join(folder, sha256("picture a")), "utf8")).toBe("picture a");
    expect(await readFile(path.join(folder, sha256("# One")), "utf8")).toBe("# One");
    expect((await readdir(folder)).sort()).toEqual([sha256("# One"), sha256("picture a")].sort());

    expect(await seedFileCache(book, WORKSPACE, files.slice(0, 3), { env })).toEqual({ placed: 0, present: 2, skipped: 0, removed: 0 });

    // The book's own file is never touched: editing it leaves the kept copy to fail its hash check, not the other way round.
    expect(await readFile(path.join(book, "chapter.md"), "utf8")).toBe("# One");

    for (const workspace of ["default", "", null, "../escape", "has space"]) {
      expect(await seedFileCache(book, workspace, files, { env })).toEqual({ placed: 0, present: 0, skipped: 0, removed: 0 });
    }
    expect(await readdir(runnerFilesDir(env))).toEqual([WORKSPACE]);
  });

  it("stays under its size: the least recently used files go before new ones are added", async () => {
    const home = await tempDir("aldus-cache-home-");
    const book = await tempDir("aldus-cache-book-");
    const env = { ALDUS_HOME: home };
    const folder = path.join(runnerFilesDir(env), "ws_other");
    await mkdir(folder, { recursive: true });
    const old = path.join(folder, sha256("old"));
    const recent = path.join(folder, sha256("recent"));
    await writeFile(old, "x".repeat(400));
    await writeFile(recent, "y".repeat(400));
    await utimes(old, new Date(Date.now() - 86_400_000), new Date(Date.now() - 86_400_000));

    await writeFile(path.join(book, "new.bin"), "z".repeat(300));
    await writeFile(path.join(book, "huge.bin"), "w".repeat(5_000));
    const result = await seedFileCache(
      book,
      WORKSPACE,
      [
        { path: "new.bin", sha256: sha256("z".repeat(300)), bytes: 300 },
        { path: "huge.bin", sha256: sha256("w".repeat(5_000)), bytes: 5_000 },
      ],
      { env, maxBytes: 1_000 },
    );

    expect(result).toEqual({ placed: 1, present: 0, skipped: 1, removed: 1 });
    expect(existsSync(old)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    expect((await stat(path.join(runnerFilesDir(env), WORKSPACE, sha256("z".repeat(300))))).size).toBe(300);
    expect(existsSync(path.join(runnerFilesDir(env), WORKSPACE, sha256("w".repeat(5_000))))).toBe(false);
  });

  it("never throws, whatever the folder is", async () => {
    const home = await tempDir("aldus-cache-home-");
    await mkdir(path.join(home, "cache"), { recursive: true });
    // A file where the folder should be.
    await writeFile(path.join(home, "cache", "files"), "in the way");
    expect(await seedFileCache(home, WORKSPACE, [{ path: "x", sha256: sha256("x"), bytes: 1 }], { env: { ALDUS_HOME: home } })).toMatchObject({ placed: 0 });
  });

  it("supports POST /o?m=head batch existence checks and concurrent out-of-order multipart uploads", async () => {
    const spool = await tempDir("aldus-bridge-v4-");
    const presentKey = `ws/${WORKSPACE}/${sha256("already-here")}`;
    const missingKey = `ws/${WORKSPACE}/${sha256("not-here")}`;
    const uploaded = new Map<string, Buffer>();
    const desk = new LinkDesk(async (ask) => ({
      head: Object.fromEntries((ask.head ?? []).map((key) => [key, key === presentKey])),
      write: (ask.write ?? []).map((entry) => ({
        key: entry.key,
        present: false,
        target: { mode: "single" as const, storageId: `r2:${entry.key.split("/")[2]}`, url: `https://upload.test/${entry.key}`, headers: {} },
      })),
    }), 5);
    const fakeApi = {
      async uploadBlob(target: { url: string }, source: Uint8Array | { filePath: string; bytes: number }) {
        const buf = source instanceof Uint8Array ? Buffer.from(source) : await readFile(source.filePath);
        uploaded.set(target.url, buf);
      },
    } as unknown as AldusApiClient;
    const bridge = await startBridge({ workspaceId: WORKSPACE, desk, api: fakeApi, spoolDir: spool });

    try {
      // Batch HEAD returns `{ present: string[] }` matching cloud `r2-bridge.ts` and rejects foreign workspaces.
      const batchRes = await fetch(`${bridge.url}/o?m=head`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ keys: [presentKey, missingKey, presentKey] }),
      });
      expect(batchRes.status).toBe(200);
      expect(await batchRes.json()).toEqual({ present: [presentKey] });

      const foreignRes = await fetch(`${bridge.url}/o?m=head`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ keys: [`ws/other_ws/${"a".repeat(64)}`] }),
      });
      expect(foreignRes.status).toBe(403);

      // Concurrent out-of-order multipart upload (parts 3, 1, 2 sent simultaneously).
      const chunks = ["first-chunk-", "second-chunk-", "third-chunk!"];
      const whole = Buffer.concat(chunks.map((c) => Buffer.from(c)));
      const key = `ws/${WORKSPACE}/${sha256(whole)}`;
      const base = `${bridge.url}/o/${key.split("/").map(encodeURIComponent).join("/")}?m=parts`;
      const started = (await (await fetch(base, { method: "POST", headers: { "content-type": "application/pdf" } })).json()) as { uploadId: string };

      const partResults = await Promise.all(
        [3, 1, 2].map(async (partNumber) => {
          const body = Buffer.from(chunks[partNumber - 1]!);
          const res = await fetch(`${base}&u=${encodeURIComponent(started.uploadId)}&p=${partNumber}`, {
            method: "PUT",
            headers: { "content-type": "application/octet-stream", "content-length": String(body.length) },
            body,
          });
          expect(res.status).toBe(200);
          return (await res.json()) as { partNumber: number; etag: string };
        }),
      );

      // Duplicate partNumber in complete payload is rejected cleanly without consuming the upload.
      const dupRes = await fetch(`${base}&u=${encodeURIComponent(started.uploadId)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ parts: [partResults[0], partResults[0]] }),
      });
      expect(dupRes.status).toBe(400);

      const done = await fetch(`${base}&u=${encodeURIComponent(started.uploadId)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ parts: partResults }),
      });
      expect(done.status).toBe(200);
      expect(await done.json()).toEqual({ key, size: whole.length, etag: sha256(whole) });
      expect(uploaded.get(`https://upload.test/${key}`)?.toString()).toBe(whole.toString());
      expect(await readdir(spool)).toEqual([]);
    } finally {
      await bridge.close();
    }
  });
});
