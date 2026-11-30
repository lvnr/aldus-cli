import { createHash, randomBytes } from "node:crypto";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { access, mkdir, readdir, readFile, realpath, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer as createNetServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { type AldusApiClient, AldusApiError, CLI_USER_AGENT, type CliMe, type RunnerCall, type RunnerHello } from "./api.js";
import { aldusHomeDir, writePrivateJson } from "./auth.js";
import { type Bridge, LinkDesk, startBridge } from "./bridge.js";
import { runnerFilesDir } from "./file-cache.js";
import { sha256Hex } from "./lock.js";
import { CLI_VERSION } from "./version.js";
import { engineWasmOptions, resolveWasmPath } from "./wasm.js";

/*
 * `aldus runner`: this computer does Aldus's heavy work.
 *
 * Laying out a book's pages, drawing its page and cover pictures, making the print file and
 * checking a PDF run on a small machine in Aldus's cloud. While the runner is on, they run
 * here instead: the runner downloads the same server program the cloud machine runs, starts
 * it as its own process on 127.0.0.1, and passes it each call Aldus sends. The program reads
 * and writes the book's files through a local bridge (bridge.ts), which holds no keys of its
 * own. When the runner is away, or a call fails here, Aldus's own machine does the work.
 */

export type RunnerEvent =
  | { event: "ready"; runnerId: string; workspaceId: string; who: string; name: string; commands: number; pid: number }
  | {
      event: "call";
      id: string;
      command: string;
      outcome: "done" | "failed" | "stopped" | "refused";
      status: number | null;
      ms: number;
      error?: string;
    }
  | { event: "problem"; message: string }
  | { event: "note"; message: string }
  | { event: "already"; pid: number; since: string; calls: number }
  | { event: "stopped"; reason: StopReason; calls: number };

export type StopReason = "signal" | "idle" | "once" | "natives" | "unavailable" | "failed";

export type RunnerOptions = {
  api: AldusApiClient;
  apiUrl: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  /** Stops the runner (Ctrl-C, `aldus runner --stop`). */
  signal: AbortSignal;
  emit: (event: RunnerEvent) => void;
  /** Leave at the first poll that brings no call. */
  once?: boolean;
  /** How many calls are carried out at once. */
  parallel?: number;
};

/** How many calls the runner carries out at once unless told otherwise. */
export const DEFAULT_PARALLEL = 4;
const MIN_POLL_GAP_MS = 250;
const RESULT_TRIES = 6;
const READY_TRIES = 5;
const MACHINE_START_TRIES = 6;
const HEALTH_WAIT_MS = 60_000;
const STEADY_MS = 60_000;
const HEARTBEAT_MS = 10_000;
const STATE_FRESH_MS = 45_000;
const BUNDLE_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const CALL_START_WAIT_MS = 20_000;

/* ------------------------------------------------------------------------ */
/* The runners on this computer                                             */
/* ------------------------------------------------------------------------ */

/** What a running runner keeps in `~/.aldus/runner/<key>.json`, so other commands can find and stop it. */
export type RunnerState = {
  pid: number;
  machinePid: number | null;
  apiUrl: string;
  workspaceId: string | null;
  runnerId: string | null;
  who: string | null;
  name: string;
  version: string;
  startedAt: string;
  updatedAt: string;
  ready: boolean;
  calls: number;
  failed: number;
  lastCallAt: string | null;
};

export function runnerStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(aldusHomeDir(env), "runner");
}

function stateFileFor(env: NodeJS.ProcessEnv, apiUrl: string, userId: string, workspaceId: string): string {
  const key = sha256Hex(new TextEncoder().encode(`${apiUrl}\n${userId}\n${workspaceId}`)).slice(0, 16);
  return path.join(runnerStateDir(env), `${key}.json`);
}

function pidAlive(pid: number | null | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && typeof error === "object" && "code" in error && error.code === "EPERM");
  }
}

async function readState(file: string): Promise<RunnerState | null> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as RunnerState;
    return parsed && typeof parsed === "object" && typeof parsed.pid === "number" && typeof parsed.apiUrl === "string" ? parsed : null;
  } catch {
    return null;
  }
}

function stateAlive(state: RunnerState): boolean {
  const updated = Date.parse(state.updatedAt);
  return pidAlive(state.pid) && Number.isFinite(updated) && Date.now() - updated < STATE_FRESH_MS;
}

/** The runners alive on this computer (for one Aldus when `apiUrl` is given). Notes left by runners that are gone are cleared. */
export async function listRunners(env: NodeJS.ProcessEnv = process.env, apiUrl?: string): Promise<(RunnerState & { file: string })[]> {
  const dir = runnerStateDir(env);
  const alive: (RunnerState & { file: string })[] = [];
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(dir, name);
    const state = await readState(file);
    if (!state) continue;
    if (!stateAlive(state)) {
      if (!pidAlive(state.pid)) await rm(file, { force: true }).catch(() => undefined);
      continue;
    }
    if (!apiUrl || state.apiUrl === apiUrl) alive.push({ ...state, file });
  }
  return alive.sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Stops the runners alive on this computer; returns those it stopped. A runner in this very process is left alone. */
export async function stopRunners(env: NodeJS.ProcessEnv = process.env, apiUrl?: string): Promise<RunnerState[]> {
  const stopped: RunnerState[] = [];
  for (const state of await listRunners(env, apiUrl)) {
    if (state.pid === process.pid) continue;
    try {
      process.kill(state.pid, "SIGTERM");
    } catch {
      continue;
    }
    for (let waited = 0; waited < 15_000 && pidAlive(state.pid); waited += 100) await realSleep(100);
    if (pidAlive(state.pid)) {
      try {
        process.kill(state.pid, "SIGKILL");
      } catch {
        // Gone in the meantime.
      }
    }
    // A runner that was cut off couldn't stop the program it had started.
    const machinePid = (await readState(state.file))?.machinePid ?? null;
    if (machinePid && machinePid !== process.pid && pidAlive(machinePid)) {
      await realSleep(500);
      if (pidAlive(machinePid)) {
        try {
          process.kill(machinePid, "SIGTERM");
        } catch {
          // Gone in the meantime.
        }
      }
    }
    await rm(state.file, { force: true }).catch(() => undefined);
    stopped.push(state);
  }
  return stopped;
}

/* ------------------------------------------------------------------------ */
/* Making ready: the server program, the layout engine, the native packages */
/* ------------------------------------------------------------------------ */

/** `~/.aldus/cache/runner`: the server programs Aldus sent, each named by its hash. */
export function runnerBundleDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(aldusHomeDir(env), "cache", "runner");
}

/** This package's own `package.json`: where the server program finds `sharp` and `@resvg/resvg-js`. */
export function ownPackageJson(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
}

/** Downloads the server program Aldus names (or finds it in the cache) and checks its SHA-256. */
export async function ensureBundle(
  bundle: RunnerHello["bundle"],
  options: { env?: NodeJS.ProcessEnv; fetch?: typeof fetch; apiUrl?: string } = {},
): Promise<string> {
  if (!bundle || !/^[0-9a-f]{64}$/.test(bundle.sha256 ?? "") || typeof bundle.url !== "string" || !bundle.url) {
    throw new Error("Aldus didn't name the program to run for its heavy work.");
  }
  // From an Aldus reached over https, the program comes over https too.
  if (options.apiUrl?.startsWith("https:") && !bundle.url.startsWith("https:")) {
    throw new Error("Aldus named a program for its heavy work at an address that isn't secure; it was not downloaded.");
  }

  const dir = runnerBundleDir(options.env);
  const target = path.join(dir, `${bundle.sha256}.mjs`);
  const held = await readFile(target).catch(() => null);

  if (held && sha256Hex(new Uint8Array(held.buffer, held.byteOffset, held.byteLength)) === bundle.sha256) {
    const now = new Date();
    await utimes(target, now, now).catch(() => undefined);
    return target;
  }

  const response = await (options.fetch ?? globalThis.fetch)(bundle.url, { headers: { "user-agent": CLI_USER_AGENT } });
  if (!response.ok) {
    throw new AldusApiError(`Couldn't download the program for Aldus's heavy work (${response.status}).`, response.status);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  const actual = sha256Hex(bytes);
  if (actual !== bundle.sha256) {
    throw new Error(
      `The program for Aldus's heavy work arrived damaged (SHA-256 ${actual.slice(0, 12)}…, expected ${bundle.sha256.slice(0, 12)}…).`,
    );
  }

  await mkdir(dir, { recursive: true });
  const partial = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile(partial, bytes);
  await rename(partial, target);

  // Programs from earlier releases of Aldus, unused for a week, are let go.
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const other = path.join(dir, name);
    if (other === target || !name.endsWith(".mjs")) continue;
    const info = await stat(other).catch(() => null);
    if (info?.isFile() && Date.now() - info.mtimeMs > BUNDLE_KEEP_MS) await rm(other, { force: true }).catch(() => undefined);
  }

  return target;
}

const SYSTEM_ENV = [
  "PATH", "Path", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "TMP", "TEMP",
  "SystemRoot", "SYSTEMROOT", "windir", "COMSPEC", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH",
  "NODE_EXTRA_CA_CERTS",
];

/** What a process this tool starts is told of its surroundings: where programs and temp files are, never the sign-in. */
function systemEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of SYSTEM_ENV) {
    const value = env[name];
    if (typeof value === "string" && value) out[name] = value;
  }
  return out;
}

/** Returns the path to an executable if it exists and is runnable; null otherwise. */
async function executableAt(candidate: string): Promise<string | null> {
  try {
    await access(candidate, fsConstants.X_OK);
    return candidate;
  } catch {
    return null;
  }
}

/** Finds a binary on PATH (or Windows `.exe`), returning its full path or null. */
async function findOnPath(name: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const pathEnv = env.PATH ?? env.Path ?? "";
  const exts = process.platform === "win32" ? [".exe", ".cmd", ""] : [""];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const found = await executableAt(path.join(dir, `${name}${ext}`));
      if (found) return found;
    }
  }
  return null;
}

/**
 * Resolves a native `matenadar` binary for `LocalMachine`, returning null to stay on WASM.
 * Honors explicit `MATENADAR_BIN` (with `0`/`wasm`/`false` opting out), else looks for a
 * revision-pinned binary under `~/.aldus/bin/matenadar-<shortRev>`.
 */
async function resolveNativeMatenadar(env: NodeJS.ProcessEnv, revision?: string | null): Promise<string | null> {
  const explicit = env.MATENADAR_BIN?.trim();
  if (explicit) {
    if (/^(0|false|off|wasm|none)$/i.test(explicit)) return null;
    return executableAt(path.resolve(explicit));
  }
  const shortRev = typeof revision === "string" && /^[0-9a-f]{12,40}$/i.test(revision) ? revision.slice(0, 12) : null;
  const binDir = path.join(aldusHomeDir(env), "bin");
  const suffix = process.platform === "win32" ? ".exe" : "";
  if (shortRev) {
    const pinned = await executableAt(path.join(binDir, `matenadar-${shortRev}${suffix}`));
    if (pinned) return pinned;
  }
  return null;
}

/** Resolves `pdftoppm` (Poppler) if installed, for fast native PDF rendering and ink checks. */
async function resolveNativePdftoppm(env: NodeJS.ProcessEnv): Promise<string | null> {
  const explicit = env.PDFTOPPM_BIN?.trim();
  if (explicit) {
    if (/^(0|false|off|none)$/i.test(explicit)) return null;
    return executableAt(path.resolve(explicit));
  }
  return findOnPath("pdftoppm", env);
}

/** Why `sharp` and `@resvg/resvg-js` can't be loaded from the package at `from`; null when they can. */
export function nativesProblem(from: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  // In a process of its own: a native package that doesn't fit this computer may take its process down with it.
  const script = 'const need=require("node:module").createRequire(process.argv[1]);need("sharp");need("@resvg/resvg-js");';
  return new Promise((resolve) => {
    execFile(process.execPath, ["-e", script, from], { env: systemEnv(env), timeout: 30_000, windowsHide: true }, (error, _stdout, stderr) => {
      if (!error) return resolve(null);
      const said = String(stderr || error.message).split("\n").map((line) => line.trim()).filter(Boolean);
      resolve(said.find((line) => /^Error|Cannot find|Could not load/i.test(line)) ?? said[0] ?? "they could not be loaded");
    });
  });
}

/* ------------------------------------------------------------------------ */
/* The local machine server                                                 */
/* ------------------------------------------------------------------------ */

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => (port ? resolve(port) : reject(new Error("No free port on this computer."))));
    });
  });
}

function healthy(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = httpRequest({ host: "127.0.0.1", port, path: "/health", method: "GET", timeout: 2_000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
    req.end();
  });
}

/** A JSON answer as the cloud reads the machine server's: an object as it is, anything else wrapped. */
function answerBody(text: string, status: number): Record<string, unknown> {
  try {
    const value: unknown = text ? JSON.parse(text) : {};
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : { result: value };
  } catch {
    return { error: text.slice(0, 2000) || `The machine server answered ${status} with nothing readable.` };
  }
}

export type MachineSettings = {
  bundlePath: string;
  /** The machine server's whole environment, but its port. */
  env: Record<string, string>;
  /** The word this runner chose for this run: the program takes work only from a caller that says it. */
  word?: string;
};

/** How much the file cache may hold, in MiB: what `aldus pull` and `aldus push` may place there (file-cache.ts). */
export const RUNNER_CACHE_MAX_MB = 8192;

/**
 * The server program as a process of its own, kept running: started again (after a short
 * wait, longer each time) when it stops, until it has failed to start too many times.
 */
export class LocalMachine {
  port = 0;
  pid: number | null = null;
  private child: ChildProcess | null = null;
  private state: "down" | "starting" | "ready" | "closed" = "down";
  private waiters: { resolve: () => void; reject: (error: Error) => void }[] = [];
  private failures = 0;
  private readySince = 0;
  private said = "";
  private restart: ReturnType<typeof setTimeout> | null = null;
  private failed: Error | null = null;
  private readonly settings: MachineSettings;
  private readonly hooks: { problem: (message: string) => void; changed?: () => void };

  constructor(settings: MachineSettings, hooks: { problem: (message: string) => void; changed?: () => void } = { problem: () => undefined }) {
    this.settings = settings;
    this.hooks = hooks;
  }

  start(): void {
    if (this.state === "down" && !this.failed) void this.launch();
  }

  /** Resolves once the server answers `/health`; rejects when it can't be started, or `signal` fires. */
  whenReady(signal?: AbortSignal): Promise<void> {
    if (this.state === "ready") return Promise.resolve();
    if (this.failed) return Promise.reject(this.failed);
    if (this.state === "closed") return Promise.reject(new Error("The machine server was stopped."));
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
        reject: (error: Error) => {
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
      };
      const onAbort = () => {
        this.waiters = this.waiters.filter((item) => item !== waiter);
        reject(new Error("stopped"));
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  private settle(error?: Error): void {
    const waiting = this.waiters;
    this.waiters = [];
    for (const waiter of waiting) {
      if (error) waiter.reject(error);
      else waiter.resolve();
    }
  }

  private async launch(): Promise<void> {
    if (this.state === "closed") return;
    this.state = "starting";
    this.said = "";

    let child: ChildProcess;
    let port: number;
    try {
      port = await freePort();
      // By its real path: the program starts its server only when it is the file Node was started with.
      const program = await realpath(this.settings.bundlePath).catch(() => this.settings.bundlePath);
      // Its input stays open for as long as this runner lives, so the program can tell when the runner is gone.
      child = spawn(process.execPath, [program], {
        env: { ...this.settings.env, PORT: String(port) },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      this.stopped(null, `it could not be started (${error instanceof Error ? error.message : String(error)})`);
      return;
    }

    this.child = child;
    this.pid = child.pid ?? null;
    this.hooks.changed?.();
    // Should this process end without stopping it, the program goes with it.
    const reap = () => void child.kill("SIGKILL");
    process.once("exit", reap);
    child.once("exit", () => process.removeListener("exit", reap));
    child.stdout?.resume();
    child.stdin?.on("error", () => undefined);
    child.stderr?.on("data", (chunk: Buffer) => {
      this.said = `${this.said}${chunk.toString("utf8")}`.slice(-2000);
    });
    child.once("error", (error) => this.stopped(child, `it could not be started (${error.message})`));
    child.once("exit", (code, signal) => this.stopped(child, signal ? `it was stopped (${signal})` : `it stopped (exit ${code ?? "unknown"})`));

    const deadline = Date.now() + HEALTH_WAIT_MS;
    while (this.child === child && this.state === "starting") {
      if (await healthy(port)) {
        if (this.child !== child || this.state !== "starting") return;
        this.port = port;
        this.state = "ready";
        this.readySince = Date.now();
        this.settle();
        return;
      }
      if (Date.now() > deadline) {
        // Never answered: stopped, and started again like any other stop.
        child.kill("SIGKILL");
        return;
      }
      await realSleep(100);
    }
  }

  /** The process is gone (or never began): started again unless this was asked for, or it keeps failing. */
  private stopped(child: ChildProcess | null, how: string): void {
    if (child && this.child !== child) return;
    const wasReady = this.state === "ready";
    this.child = null;
    this.pid = null;
    this.port = 0;
    this.hooks.changed?.();
    if (this.state === "closed") return;
    this.state = "down";

    if (wasReady && Date.now() - this.readySince > STEADY_MS) this.failures = 0;
    this.failures += 1;
    const last = this.said.split("\n").map((line) => line.trim()).filter(Boolean).pop();
    const why = `${how}${last ? `: ${last.slice(0, 300)}` : ""}`;

    if (this.failures >= MACHINE_START_TRIES) {
      this.failed = new Error(`The program for Aldus's heavy work won't stay running on this computer; ${why}.`);
      this.settle(this.failed);
      return;
    }

    if (wasReady) this.hooks.problem(`The program doing Aldus's heavy work stopped unexpectedly; ${why}. Starting it again.`);
    this.restart = setTimeout(() => {
      this.restart = null;
      void this.launch();
    }, Math.min(30_000, 500 * 2 ** (this.failures - 1)));
  }

  /**
   * Passes one command to the server (`POST /<command>` with its JSON input), as Aldus's own
   * cloud does, and returns its HTTP status and JSON body. Aborting `signal` closes the
   * request, which stops the command. Rejects when the server can't answer (it stopped).
   */
  call(command: string, input: unknown, meta: { workspaceId: string; requestId: string }, signal: AbortSignal): Promise<{ status: number; body: Record<string, unknown> }> {
    return new Promise((resolve, reject) => {
      if (this.state !== "ready") return reject(new Error("the program that does the work isn't running"));
      if (signal.aborted) return reject(new Error("stopped"));

      const payload = Buffer.from(JSON.stringify(input ?? {}), "utf8");
      // No time limit of its own: a page build may take many minutes before its answer begins.
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port: this.port,
          method: "POST",
          path: `/${command.split("/").map(encodeURIComponent).join("/")}`,
          headers: {
            "content-type": "application/json",
            "content-length": payload.byteLength,
            "x-aldus-workspace": meta.workspaceId,
            "x-aldus-request-id": meta.requestId,
            ...(this.settings.word ? { "x-aldus-local-token": this.settings.word } : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("error", fail);
          res.on("end", () => {
            signal.removeEventListener("abort", onAbort);
            const status = res.statusCode ?? 502;
            resolve({ status, body: answerBody(Buffer.concat(chunks).toString("utf8"), status) });
          });
        },
      );
      const fail = (error: Error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      };
      const onAbort = () => {
        req.destroy();
        fail(new Error("stopped"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      req.on("error", () => fail(new Error("the program that does the work stopped before it answered")));
      req.end(payload);
    });
  }

  async close(): Promise<void> {
    this.state = "closed";
    if (this.restart) clearTimeout(this.restart);
    this.restart = null;
    this.settle(new Error("The machine server was stopped."));

    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;

    const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill("SIGTERM");
    const hard = setTimeout(() => child.kill("SIGKILL"), 5_000);
    await gone;
    clearTimeout(hard);
  }
}

/* ------------------------------------------------------------------------ */
/* The runner                                                               */
/* ------------------------------------------------------------------------ */

/** Waits for the machine server to answer, for at most `ms`. */
async function readyWithin(machine: LocalMachine, signal: AbortSignal, ms: number): Promise<void> {
  const late = new AbortController();
  const onAbort = () => late.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => late.abort(), ms);
  try {
    await machine.whenReady(late.signal);
  } catch (error) {
    throw signal.aborted ? error : new Error("the program that does the work isn't running");
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

const isApiError = (error: unknown, ...statuses: number[]): error is AldusApiError =>
  error instanceof AldusApiError && statuses.includes(error.status);

/** The runner's id is unknown or ended: Aldus wants a new hello. */
function isRunnerGone(error: unknown): boolean {
  if (!isApiError(error, 404)) return false;
  const body = error.body;
  return Boolean(body && typeof body === "object" && "error" in body && body.error === "runner_gone");
}

/** Aldus has runners turned off, or isn't set up for them: its own machine does the work. */
function isRunnersOff(error: unknown): error is AldusApiError {
  if (!isApiError(error, 503)) return false;
  const body = error.body;
  return Boolean(body && typeof body === "object" && "error" in body && (body.error === "runners_off" || body.error === "runners_unavailable"));
}

/** A refusal that trying again won't change: not signed in, not allowed, or a request Aldus can't read. */
function isRefusal(error: unknown): boolean {
  return error instanceof AldusApiError && error.status >= 400 && error.status < 500 && ![404, 408, 409, 425, 429].includes(error.status);
}

const positive = (value: unknown, fallback: number, least = 1): number =>
  typeof value === "number" && Number.isFinite(value) && value >= least ? value : fallback;

type Session = {
  hello: RunnerHello;
  runnerId: string;
  commands: Set<string>;
  bridge: Bridge;
  machine: LocalMachine;
  /** What the machine server was started from: a hello that changes it starts another. */
  made: string;
};

/**
 * Runs until stopped, idle for `idleExitMs`, or (with `once`) the first poll with no call.
 * Returns the process exit code: 0 unless the runner could not do its work at all.
 */
export async function runRunner(options: RunnerOptions): Promise<number> {
  const { api, env, emit } = options;
  const stop = options.signal;
  const parallel = Math.max(1, Math.min(16, Math.floor(options.parallel ?? DEFAULT_PARALLEL)));
  const stopped = new Promise<void>((resolve) => {
    if (stop.aborted) resolve();
    else stop.addEventListener("abort", () => resolve(), { once: true });
  });
  const pause = (ms: number) => Promise.race([options.sleep(ms), stopped]);
  // A name for this computer that tells two of an author's computers apart without saying what they are.
  const name = `computer-${createHash("sha256").update(os.hostname() || "this computer").digest("hex").slice(0, 8)}`;
  /** Fires when the runner is leaving, whatever the reason: what is under way is answered at once and let go. */
  const ending = new AbortController();
  if (stop.aborted) ending.abort();
  else stop.addEventListener("abort", () => ending.abort(), { once: true });

  let outage = 0;
  /** Calls Aldus until it answers: a dropped connection or a server error is tried again, a refusal is thrown. */
  const reach = async <T>(what: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    for (let wait = 1_000; ; wait = Math.min(30_000, wait * 2)) {
      try {
        const answer = await what(stop);
        if (outage > 1) emit({ event: "note", message: "Back in touch with Aldus." });
        outage = 0;
        return answer;
      } catch (error) {
        if (stop.aborted || isRefusal(error) || isRunnerGone(error) || isRunnersOff(error) || isApiError(error, 404, 405)) throw error;
        outage += 1;
        if (outage === 2) emit({ event: "problem", message: "Can't reach Aldus right now. Trying again until it answers." });
        await pause(wait);
        if (stop.aborted) throw error;
      }
    }
  };

  // Who this is, so that one sign-in runs one runner on this computer.
  let me: CliMe;
  try {
    me = await reach(() => api.getMe());
  } catch (error) {
    if (stop.aborted) return 0;
    throw error;
  }
  const who = me.user.name?.trim() || me.user.email?.trim() || me.workspaceId;
  const stateFile = stateFileFor(env, options.apiUrl, me.user.id, me.workspaceId);
  const other = await readState(stateFile);

  if (other && stateAlive(other)) {
    emit({ event: "already", pid: other.pid, since: other.startedAt, calls: other.calls });
    return 0;
  }

  const state: RunnerState = {
    pid: process.pid,
    machinePid: null,
    apiUrl: options.apiUrl,
    workspaceId: me.workspaceId,
    runnerId: null,
    who,
    name,
    version: CLI_VERSION,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ready: false,
    calls: 0,
    failed: 0,
    lastCallAt: null,
  };
  let saving: Promise<void> = Promise.resolve();
  let closed = false;
  const save = (): Promise<void> => {
    state.updatedAt = new Date().toISOString();
    saving = saving.then(() => (closed ? undefined : writePrivateJson(stateFile, state))).catch(() => undefined);
    return saving;
  };
  await save();
  const heartbeat = setInterval(() => void save(), HEARTBEAT_MS);

  let session: Session | null = null;
  let runnerId: string | null = null;
  let reason: StopReason = "signal";
  let exitCode = 0;

  const sayHello = () =>
    reach((signal) => api.runnerHello({ name, version: CLI_VERSION, platform: `${process.platform}-${process.arch}`, node: process.version }, signal));

  /** The server program, the engine and the native packages for this hello; then the bridge and the machine server. */
  const makeReady = async (hello: RunnerHello): Promise<Session | null> => {
    let bundlePath = "";
    let wasmPath = "";
    for (let attempt = 1; ; attempt += 1) {
      try {
        bundlePath = await ensureBundle(hello.bundle, { env, fetch: options.fetch, apiUrl: options.apiUrl });
        wasmPath = await resolveWasmPath({ cwd: options.cwd, env, apiUrl: options.apiUrl, fetch: options.fetch, ...engineWasmOptions(hello.engine, options.apiUrl) });
        break;
      } catch (error) {
        if (stop.aborted || attempt >= READY_TRIES) throw error;
        await pause(Math.min(30_000, 1_000 * 2 ** (attempt - 1)));
        if (stop.aborted) throw error;
      }
    }

    const nativeFrom = env.ALDUS_RUNNER_NATIVE_FROM?.trim() ? path.resolve(env.ALDUS_RUNNER_NATIVE_FROM.trim()) : ownPackageJson();
    const missing = await nativesProblem(nativeFrom, env);
    if (missing) {
      emit({
        event: "problem",
        message:
          "Aldus's heavy work will stay on Aldus's own machine, because two packages this computer needs for it (sharp and @resvg/resvg-js) aren't installed with the tool: run `npm i -g @askaldus/cli`, or start it through `npx -y @askaldus/cli@latest runner`.",
      });
      return null;
    }

    const made = [hello.workspaceId, bundlePath, wasmPath, nativeFrom].join("\n");
    if (session && session.made === made) {
      return { ...session, hello, runnerId: hello.runnerId, commands: new Set(hello.commands ?? []) };
    }
    if (session) {
      await session.machine.close();
      await session.bridge.close();
      session = null;
    }

    const desk = new LinkDesk((ask) => api.runnerFiles(runnerId ?? hello.runnerId, ask, stop));
    const bridge = await startBridge({
      workspaceId: hello.workspaceId,
      desk,
      api,
      fetch: options.fetch,
      spoolDir: path.join(runnerBundleDir(env), "parts", String(process.pid)),
    });
    const [nativeMatenadar, nativePdftoppm] = await Promise.all([
      resolveNativeMatenadar(env, hello.engine?.revision),
      resolveNativePdftoppm(env),
    ]);
    const localWord = randomBytes(24).toString("hex");
    const machine = new LocalMachine(
      {
        bundlePath,
        env: {
          ...systemEnv(env),
          // The program listens on this computer only (what it does by itself; said here too).
          MACHINE_HOST: "127.0.0.1",
          R2_INTERNAL_URL: bridge.url,
          ALDUS_WORKSPACE: hello.workspaceId,
          ALDUS_ENV: "production",
          MACHINE_MATENADAR_WASM: wasmPath,
          ...(nativeMatenadar ? { MATENADAR_BIN: nativeMatenadar } : {}),
          ...(nativePdftoppm ? { PDFTOPPM_BIN: nativePdftoppm } : {}),
          MACHINE_BRIDGE_PARALLEL_PARTS: "1",
          MACHINE_R2_CACHE_DIR: runnerFilesDir(env),
          MACHINE_WORKER_THREADS: "1",
          ALDUS_NATIVE_FROM: nativeFrom,
          // The cache keeps as much as `aldus pull` and `aldus push` may place in it (file-cache.ts).
          MACHINE_R2_CACHE_MAX_MB: String(RUNNER_CACHE_MAX_MB),
          // Only this runner may give the program work, and the program leaves when this runner does.
          MACHINE_LOCAL_TOKEN: localWord,
          MACHINE_EXIT_WITH_STDIN: "1",
        },
        word: localWord,
      },
      {
        problem: (message) => emit({ event: "problem", message }),
        changed: () => {
          state.machinePid = machine.pid;
          void save();
        },
      },
    );
    machine.start();

    return { hello, runnerId: hello.runnerId, commands: new Set(hello.commands ?? []), bridge, machine, made };
  };

  /** One hello and everything it needs; false when the runner has nothing to do here. */
  const begin = async (): Promise<boolean> => {
    let hello: RunnerHello;
    try {
      hello = await sayHello();
    } catch (error) {
      if (!stop.aborted && (isRunnersOff(error) || isApiError(error, 404, 405))) {
        const why = isRunnersOff(error) && error.message ? error.message : "This Aldus doesn't hand its heavy work to authors' computers yet.";
        emit({ event: "note", message: `${why} There is nothing to do here: Aldus's own machine does the work.` });
        reason = "unavailable";
        return false;
      }
      throw error;
    }
    if (!hello || typeof hello.runnerId !== "string" || typeof hello.workspaceId !== "string") {
      throw new Error("Aldus's answer to the runner's hello could not be read.");
    }
    runnerId = hello.runnerId;
    state.runnerId = hello.runnerId;
    state.workspaceId = hello.workspaceId;

    const next = await makeReady(hello);
    if (!next) {
      reason = "natives";
      return false;
    }
    session = next;
    return true;
  };

  /** Sends a call's answer, tried again while the connection is down; true when Aldus took it. */
  const sendResult = async (id: string, callId: string, status: number, body: Record<string, unknown>, given: () => boolean): Promise<boolean> => {
    for (let attempt = 1; attempt <= RESULT_TRIES; attempt += 1) {
      try {
        return await api.runnerResult(id, callId, status, body);
      } catch (error) {
        if (isRefusal(error) || isRunnerGone(error) || isApiError(error, 404) || ending.signal.aborted || given() || attempt === RESULT_TRIES) return false;
        await pause(Math.min(8_000, 500 * 2 ** (attempt - 1)));
      }
    }
    return false;
  };

  const carryOut = async (call: RunnerCall, held: Session): Promise<void> => {
    const began = Date.now();
    const command = String(call.command ?? "");
    const finish = (outcome: "done" | "failed" | "stopped" | "refused", status: number | null, error?: string) => {
      state.calls += 1;
      if (outcome !== "done") state.failed += 1;
      state.lastCallAt = new Date().toISOString();
      void save();
      emit({ event: "call", id: call.id, command, outcome, status, ms: Date.now() - began, ...(error ? { error } : {}) });
    };

    if (!held.commands.has(command)) {
      const error = `The runner on the author's computer does not carry out "${command}".`;
      await sendResult(held.runnerId, call.id, 599, { error }, () => false);
      finish("refused", 599, "not something this runner does");
      return;
    }

    const abort = new AbortController();
    let ended: "cancelled" | "gone" | "timeout" | "stopped" | null = null;
    let answered = false;
    const end = (why: NonNullable<typeof ended>) => {
      if (answered && why !== "cancelled" && why !== "gone") return;
      ended ??= why;
      abort.abort();
    };
    const onStop = () => end("stopped");
    ending.signal.addEventListener("abort", onStop, { once: true });
    if (ending.signal.aborted) onStop();

    const timeoutMs = positive(call.timeoutMs, 0);
    const limit = timeoutMs > 0 ? setTimeout(() => end("timeout"), timeoutMs) : null;
    let beating = false;
    const beat = setInterval(() => {
      if (beating) return;
      beating = true;
      api
        .runnerBeat(held.runnerId, call.id)
        .then(
          (answer) => {
            if (answer?.cancel) end("cancelled");
          },
          (error: unknown) => {
            // Another hello ended this runner's id: the call is no longer this runner's to answer.
            if (isRunnerGone(error)) end("gone");
          },
        )
        .finally(() => {
          beating = false;
        });
    }, positive(held.hello.beatEveryMs, 5_000, 20));

    let status = 599;
    let body: Record<string, unknown> = {};
    try {
      // A call taken just as the program stopped waits a little for it to be started again.
      await readyWithin(held.machine, abort.signal, CALL_START_WAIT_MS);
      ({ status, body } = await held.machine.call(command, call.input, { workspaceId: held.hello.workspaceId, requestId: call.id }, abort.signal));
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      if (ended === "timeout") {
        status = 504;
        body = { error: `The work took too long (over ${Math.round(timeoutMs / 1000)} seconds) and was stopped.` };
      } else if (ended === "stopped") {
        body = { error: "The runner on the author's computer was stopped before the work finished." };
      } else {
        body = { error: `The work could not be carried out on the author's computer: ${why}.` };
      }
    }
    answered = true;
    if (limit) clearTimeout(limit);

    // The caller gave up: nothing is sent.
    const dropped = () => ended === "cancelled" || ended === "gone";
    const sent = dropped() ? false : await sendResult(held.runnerId, call.id, status, body, dropped);
    clearInterval(beat);
    ending.signal.removeEventListener("abort", onStop);

    if (!sent && dropped()) finish("stopped", null, ended === "gone" ? "another runner took over" : "Aldus stopped waiting for it");
    else if (status === 200) finish("done", status);
    else finish("failed", status, typeof body.error === "string" && body.error ? body.error : `it answered ${status}`);
  };

  const shutDown = async (): Promise<void> => {
    clearInterval(heartbeat);
    const open: Session | null = session;
    session = null;
    if (open) {
      await open.machine.close().catch(() => undefined);
      await open.bridge.close().catch(() => undefined);
    }
    await rm(path.join(runnerBundleDir(env), "parts", String(process.pid)), { recursive: true, force: true }).catch(() => undefined);
    if (runnerId) {
      // Said within a few seconds or not at all: Aldus notices a silent runner on its own.
      const quick = new AbortController();
      const timer = setTimeout(() => quick.abort(), 5_000);
      await api.runnerBye(runnerId, quick.signal).catch(() => undefined);
      clearTimeout(timer);
      runnerId = null;
    }
    closed = true;
    await saving;
    await rm(stateFile, { force: true }).catch(() => undefined);
  };

  let refusal: unknown = null;
  const flights = new Set<Promise<void>>();

  try {
    if (await begin()) {
      const first: Session = session!;
      await first.machine.whenReady(stop);
      state.ready = true;
      await save();
      emit({ event: "ready", runnerId: first.runnerId, workspaceId: first.hello.workspaceId, who, name, commands: first.commands.size, pid: process.pid });

      let lastWorkAt = Date.now();
      let gone = 0;

      while (!stop.aborted) {
        const held: Session = session!;

        if (flights.size >= parallel) {
          await Promise.race([...flights, stopped]);
          continue;
        }
        await held.machine.whenReady(stop);

        const began = Date.now();
        let call: RunnerCall | null = null;
        try {
          // A poll that outlives its wait by far was lost on the way.
          const lost = new AbortController();
          const onStop = () => lost.abort();
          stop.addEventListener("abort", onStop, { once: true });
          const timer = setTimeout(() => lost.abort(), positive(held.hello.pollWaitMs, 20_000) + 15_000);
          try {
            call = (await api.runnerNext(held.runnerId, lost.signal))?.call ?? null;
          } finally {
            clearTimeout(timer);
            stop.removeEventListener("abort", onStop);
          }
          if (outage > 1) emit({ event: "note", message: "Back in touch with Aldus." });
          outage = 0;
          gone = 0;
        } catch (error) {
          if (stop.aborted) break;
          if (isRunnerGone(error)) {
            // Aldus no longer knows this runner: it was away too long, a new release of Aldus brings another program, or another hello took its name.
            gone += 1;
            if (gone === 4) {
              emit({ event: "problem", message: "Aldus keeps ending this runner: a new release of Aldus may be going out, or another runner with this computer's name is signed in as you. Still trying." });
            }
            // The first time, hello at once; when it keeps happening, after a wait that grows.
            if (gone > 1) await pause(Math.min(60_000, 1_000 * 2 ** (gone - 2)));
            if (stop.aborted || !(await begin())) break;
            continue;
          }
          if (isRefusal(error)) throw error;
          if (flights.size === 0 && Date.now() - lastWorkAt >= positive(held.hello.idleExitMs, 3_600_000)) {
            reason = "idle";
            break;
          }
          outage += 1;
          if (outage === 2) emit({ event: "problem", message: "Can't reach Aldus right now. Trying again until it answers." });
          await pause(Math.min(30_000, 1_000 * 2 ** Math.min(outage - 1, 5)));
          continue;
        }

        if (call && typeof call.id === "string") {
          lastWorkAt = Date.now();
          const flight: Promise<void> = carryOut(call, held)
            .catch((error: unknown) => emit({ event: "problem", message: error instanceof Error ? error.message : String(error) }))
            .finally(() => {
              flights.delete(flight);
              lastWorkAt = Date.now();
            });
          flights.add(flight);
          continue;
        }

        if (flights.size === 0) {
          if (options.once) {
            reason = "once";
            break;
          }
          if (Date.now() - lastWorkAt >= positive(held.hello.idleExitMs, 3_600_000)) {
            reason = "idle";
            break;
          }
        }
        // A poll answered at once must not turn into a tight loop.
        const took = Date.now() - began;
        if (took < MIN_POLL_GAP_MS) await pause(MIN_POLL_GAP_MS - took);
      }

    }
  } catch (error) {
    if (!stop.aborted) {
      if (isRefusal(error)) {
        // Signed out or not allowed: said by the caller, in its own words.
        refusal = error;
      } else {
        emit({ event: "problem", message: error instanceof Error ? error.message : String(error) });
        reason = "failed";
        exitCode = 1;
      }
    }
  }

  // With `once` or after an idle hour nothing is under way; on any other way out, what is under way is answered at once.
  ending.abort();
  await Promise.allSettled([...flights]);
  await shutDown();
  if (refusal) throw refusal;
  emit({ event: "stopped", reason, calls: state.calls });
  return exitCode;
}
