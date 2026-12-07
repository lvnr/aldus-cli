import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { existsSync } from "node:fs";

import { writeAgentFiles } from "./agents.js";
import {
  AldusApiClient,
  AldusApiError,
  type BookLinks,
  bookLinksFor,
  type BuildKind,
  type BuildStatus,
  type CheckpointResponse,
  type CliMe,
  type CommitCheckpointFile,
  downloadUrlForEntry,
  type MatenadarEngineInfo,
  MULTIPART_THRESHOLD_BYTES,
  resolveUploadTarget,
} from "./api.js";
import {
  clearCredentials,
  credentialsPath,
  DEFAULT_API_URL,
  normalizeApiUrl,
  type ResolvedAuth,
  resolveAuth,
  saveCredentials,
  writePrivateJson,
} from "./auth.js";
import { parseTrim, SETTINGS_REL_PATH } from "./design.js";
import { seedFileCache } from "./file-cache.js";
import { aldusFontsFrom } from "./fonts.js";
import {
  extractRequiredRefsDetailed,
  findMissingRefs,
  isIgnoredPath,
  LOCK_DIR,
  type LockFile,
  type LockFileEntry,
  normalizeRelPath,
  readLock,
  requireLock,
  scanWorkspace,
  sha256Hex,
  writeLock,
} from "./lock.js";
import { login, OAuthError, revokeToken, TokenSession } from "./oauth.js";
import { DEFAULT_PARALLEL, listRunners, type RunnerEvent, type RunnerState, runRunner, stopRunners } from "./runner.js";
import { CLI_VERSION, PACKAGE_NAME } from "./version.js";
import { buildLocalPages, type FontSource, MATENADAR_WASM_REVISION, type PreviewManifest } from "./wasm.js";

export { CLI_VERSION, PACKAGE_NAME };

export type CliContext = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  now?: () => Date;
  /** Waits between polls (sign-in codes, builds); tests pass a fast one. */
  sleep?: (ms: number) => Promise<void>;
  /** Opens a browser for `aldus login`; defaults to the system's. */
  openBrowser?: (url: string) => Promise<boolean>;
  /** Whether a browser can open here; detected when unset. */
  canOpenBrowser?: boolean;
  /** Stops a command that runs until told to (`aldus runner`); Ctrl-C when unset. */
  signal?: AbortSignal;
};

type Ctx = Required<Omit<CliContext, "openBrowser" | "canOpenBrowser" | "signal">> &
  Pick<CliContext, "openBrowser" | "canOpenBrowser" | "signal">;

type ParsedArgs = {
  positionals: string[];
  flags: Record<string, string | boolean>;
};

const VALUE_FLAGS = new Set([
  "dir",
  "api",
  "token",
  "expires-at",
  "workspace",
  "message",
  "m",
  "job",
  "doc",
  "dpi",
  "scale",
  "format",
  "pages",
  "wasm",
  "out",
  "font-dir",
  "timeout",
  "trim",
  "parallel",
]);

function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }

    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const name = token.slice(2);
        if (VALUE_FLAGS.has(name) && i + 1 < argv.length) {
          flags[name] = argv[++i]!;
        } else {
          flags[name] = true;
        }
      }
      continue;
    }

    if (token.startsWith("-") && token.length > 1) {
      const name = token.slice(1);
      if (VALUE_FLAGS.has(name) && i + 1 < argv.length) {
        flags[name] = argv[++i]!;
      } else {
        flags[name] = true;
      }
      continue;
    }

    positionals.push(token);
  }

  return { positionals, flags };
}

function stringFlag(flags: Record<string, string | boolean>, ...names: string[]): string | undefined {
  for (const name of names) {
    const val = flags[name];
    if (typeof val === "string" && val.length > 0) return val;
  }
  return undefined;
}

function boolFlag(flags: Record<string, string | boolean>, ...names: string[]): boolean {
  for (const name of names) {
    const val = flags[name];
    if (val === true || val === "true" || val === "1") return true;
  }
  return false;
}

function emitOut(ctx: Ctx, jsonMode: boolean, payload: unknown, humanText: string): void {
  if (jsonMode) {
    ctx.stdout(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    ctx.stdout(`${humanText}\n`);
  }
}

function emitErr(ctx: Ctx, jsonMode: boolean, payload: unknown, humanText: string): void {
  if (jsonMode) {
    ctx.stdout(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    ctx.stderr(`${humanText}\n`);
  }
}

function resolveCtx(ctx: CliContext = {}): Ctx {
  return {
    cwd: ctx.cwd ? path.resolve(ctx.cwd) : process.cwd(),
    env: ctx.env ?? process.env,
    fetch: ctx.fetch ?? globalThis.fetch,
    stdout: ctx.stdout ?? ((text: string) => process.stdout.write(text)),
    stderr: ctx.stderr ?? ((text: string) => process.stderr.write(text)),
    now: ctx.now ?? (() => new Date()),
    sleep: ctx.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
    openBrowser: ctx.openBrowser,
    canOpenBrowser: ctx.canOpenBrowser,
    signal: ctx.signal,
  };
}

/** An API client whose sign-in refreshes itself (ALDUS_TOKEN, for CI, is used as is). */
async function apiFor(ctx: Ctx, apiUrl?: string): Promise<{ api: AldusApiClient; auth: ResolvedAuth }> {
  const auth = await resolveAuth({ apiUrl, env: ctx.env, now: ctx.now() });
  const session = new TokenSession({
    credentials: auth.source === "file" ? auth.credentials : null,
    staticToken: auth.source === "env" ? auth.token : null,
    env: ctx.env,
    fetch: ctx.fetch,
    now: ctx.now,
  });
  return { api: new AldusApiClient({ apiUrl: auth.apiUrl, auth: session, fetch: ctx.fetch }), auth };
}

/** What `.aldus/book.json` keeps from the last checkpoint answer: the book's rooms and the server's engine. */
type BookMeta = {
  bookId: string;
  apiUrl: string;
  links: BookLinks;
  engine: { matenadar: MatenadarEngineInfo | null };
  savedAt: string;
};

function bookMetaPath(dir: string): string {
  return path.join(dir, LOCK_DIR, "book.json");
}

async function readBookMeta(dir: string): Promise<BookMeta | null> {
  try {
    const parsed = JSON.parse(await readFile(bookMetaPath(dir), "utf8")) as BookMeta;
    return parsed && typeof parsed === "object" && typeof parsed.bookId === "string" ? parsed : null;
  } catch {
    return null;
  }
}

async function saveBookMeta(dir: string, checkpoint: CheckpointResponse, bookId: string, apiUrl: string, now: Date): Promise<BookMeta> {
  const engine = checkpoint.engine?.matenadar;
  const meta: BookMeta = {
    bookId,
    apiUrl,
    links: bookLinksFor(apiUrl, bookId, checkpoint.links),
    engine: {
      matenadar:
        engine && typeof engine.revision === "string" && typeof engine.url === "string"
          ? { revision: engine.revision, url: engine.url, ...(engine.sha256 ? { sha256: engine.sha256 } : {}) }
          : null,
    },
    savedAt: now.toISOString(),
  };
  await writePrivateJson(bookMetaPath(dir), meta);
  return meta;
}

/**
 * Keeps the engine Aldus names after a push, so the next local build sets the pages as Aldus does. A copy kept the
 * engine of its last pull: on 7 Dec Aldus moved to Matenadar 0.4.1 and copies that only pushed built with 0.4.0.
 */
async function keepServerEngine(dir: string, bookId: string, engine: MatenadarEngineInfo | null | undefined): Promise<void> {
  if (!engine || typeof engine.revision !== "string" || typeof engine.url !== "string") return;
  const meta = await readBookMeta(dir);
  if (!meta || meta.bookId !== bookId) return;
  const kept = meta.engine?.matenadar;
  if (kept?.revision === engine.revision && kept.url === engine.url && kept.sha256 === engine.sha256) return;
  await writePrivateJson(bookMetaPath(dir), {
    ...meta,
    engine: { matenadar: { revision: engine.revision, url: engine.url, ...(engine.sha256 ? { sha256: engine.sha256 } : {}) } },
  });
}

async function linksOf(dir: string, lock: LockFile): Promise<BookLinks> {
  const meta = await readBookMeta(dir);
  return meta?.bookId === lock.bookId ? meta.links : bookLinksFor(lock.apiUrl, lock.bookId);
}

/**
 * Keeps the book's settings (its title, pen name, language and trim) beside the lock, as the
 * checkpoint gives them: `aldus pages build` reads them for a design whose pages take the
 * book's trim. Never a reason to fail a pull.
 */
async function saveBookSettings(dir: string, checkpoint: CheckpointResponse, api: AldusApiClient): Promise<boolean> {
  try {
    const entry = checkpoint.files?.[SETTINGS_REL_PATH];
    if (!entry) return false;
    const target = path.join(dir, ...SETTINGS_REL_PATH.split("/"));
    const held = await readFile(target).catch(() => null);
    if (held && sha256Hex(new Uint8Array(held.buffer, held.byteOffset, held.byteLength)) === entry.sha256) return false;
    const url = downloadUrlForEntry(checkpoint, entry);
    if (!url) return false;
    const bytes = await api.downloadBlob(url, entry.sha256);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes);
    return true;
  } catch {
    // The settings stay as they were.
    return false;
  }
}

/** The book's files, as the lock names them, placed where `aldus runner` looks before it downloads anything. */
function seedRunnerFiles(ctx: Ctx, dir: string, workspaceId: string, files: Record<string, LockFileEntry>) {
  return seedFileCache(
    dir,
    workspaceId,
    Object.entries(files).map(([filePath, entry]) => ({ path: filePath, sha256: entry.sha256, bytes: entry.bytes })),
    { env: ctx.env },
  );
}

/** When a runner began, in the reader's own words for a day and a time. */
function sinceText(iso: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? iso : at.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function runnerLine(runners: readonly RunnerState[]): string {
  const [first] = runners;
  if (!first) return "No runner is running on this computer (`aldus runner` has it do Aldus's heavy work).";
  return `A runner is doing Aldus's heavy work on this computer (since ${sinceText(first.startedAt)}, ${plural(first.calls, "call")}).`;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const listOf = (names: readonly string[]) => (names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The book's own files in a checkpoint (never the assistant's rules or local metadata). */
function bookEntries(checkpoint: CheckpointResponse) {
  return Object.values(checkpoint.files ?? {}).filter((entry) => !isIgnoredPath(entry.path));
}

function targetDir(ctx: Ctx, flags: Record<string, string | boolean>): string {
  const explicit = stringFlag(flags, "dir");
  return explicit ? path.resolve(ctx.cwd, explicit) : ctx.cwd;
}

async function writeWorkspaceFile(dir: string, relPath: string, bytes: Uint8Array): Promise<number> {
  const safeRel = normalizeRelPath(relPath);
  if (!safeRel) throw new Error(`Refusing to write unsafe relative path: ${relPath}`);
  const abs = path.join(dir, ...safeRel.split("/"));
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, bytes);
  const info = await stat(abs);
  return Math.round(info.mtimeMs);
}

const HELP_TEXT = `aldus — work on an Aldus book in a local folder (${PACKAGE_NAME} v${CLI_VERSION})

Usage:
  aldus login [--device]                          Sign in to Aldus in your browser (--device: with a code instead)
  aldus logout                                    Sign out and forget the sign-in on this computer
  aldus whoami                                    Show who is signed in
  aldus init <bookId> [--dir <path>]              Make a local copy of a book, with working rules for assistants
  aldus pull [--force]                            Bring in the latest version from Aldus
  aldus status [--check-clean]                    Show what isn't sent to Aldus yet (--check-clean: fail if anything)
  aldus push [-m <message>]                       Send your changes to Aldus, all at once
  aldus pages build [--pages 1-12] [--dpi <n>]    Lay out the pages here, at no cost and with no sign-in (--trim 8.5x11: the book's trim, when the folder doesn't say)
  aldus look [page]                               Show the laid-out pages (or one page) and any problems
  aldus files make [--format print|ebook|cover|all]  Have Aldus make the book's files, and wait for them
  aldus runner [--quiet] [--once]                 Let Aldus use this computer for its heavy work (looks, cover pictures, layouts) when that is quicker, until Ctrl-C
  aldus runner --status | --stop                  Say whether a runner is running on this computer, or stop it
  aldus version                                   Show the version (also --version, -v)

Every command takes --json. In CI, set ALDUS_TOKEN instead of signing in.`;

const HELP_JSON = {
  name: PACKAGE_NAME,
  version: CLI_VERSION,
  commands: [
    "login [--device]",
    "logout",
    "whoami",
    "init <bookId> [--dir <path>]",
    "pull [--force]",
    "status [--check-clean]",
    "push [-m <message>]",
    "pages build [--pages <list>] [--dpi <n>] [--trim <width>x<height>]",
    "look [page]",
    "files make [--format print|ebook|cover|all] [--no-wait] [--timeout <seconds>]",
    "runner [--quiet] [--once] [--parallel <n>]",
    "runner --status",
    "runner --stop",
    "version",
    "--version",
  ],
  env: {
    ALDUS_TOKEN: "a bearer token for CI",
    ALDUS_API_URL: "another Aldus (tests)",
    ALDUS_HOME: "where sign-in and caches live",
    ALDUS_RUNNER_NATIVE_FROM: "a package.json whose node_modules holds sharp and @resvg/resvg-js for `aldus runner` (this tool's own by default)",
  },
};

/** An assistant working alone can't sign in (it needs the author's click), so each answer says how the work goes on without it. */
const SIGN_IN_NEEDS_AUTHOR = "(it opens the browser and needs the author's click)";
const INIT_NOT_SIGNED_IN = `You're not signed in to Aldus: run \`aldus login\` first ${SIGN_IN_NEEDS_AUTHOR}. On unattended work, work on the book through Aldus's connector instead of a local copy.`;
const RUNNER_WITHOUT_SIGN_IN = `${SIGN_IN_NEEDS_AUTHOR}. On unattended work, carry on without the runner: Aldus's own machine does the work.`;
const RUNNER_NOT_SIGNED_IN = `You're not signed in to Aldus: run \`aldus login\` first ${RUNNER_WITHOUT_SIGN_IN}`;
const RUNNER_SIGN_IN_ENDED = `Your sign-in to Aldus has ended: run \`aldus login\` again ${RUNNER_WITHOUT_SIGN_IN}`;

async function cmdInit(args: ParsedArgs, ctx: Ctx): Promise<number> {
  const jsonMode = boolFlag(args.flags, "json");
  const bookId = args.positionals[1];
  if (!bookId) {
    emitErr(ctx, jsonMode, { ok: false, error: "Missing <bookId>. Usage: aldus init <bookId> [--dir <path>]" }, "Usage: aldus init <bookId> [--dir <path>]");
    return 1;
  }

  const dir = targetDir(ctx, args.flags);

  // Sign-in, the book and its files are checked before anything is made here.
  const { api, auth } = await apiFor(ctx, stringFlag(args.flags, "api"));
  if (!auth.token) {
    emitErr(ctx, jsonMode, { ok: false, error: "not_signed_in", message: INIT_NOT_SIGNED_IN }, INIT_NOT_SIGNED_IN);
    return 1;
  }

  const checkpoint = await api.getCheckpoint(bookId);
  const entries = bookEntries(checkpoint);

  // Download and SHA-256-verify all committed files before mutating disk.
  const downloaded = new Map<string, Uint8Array>();
  for (const entry of entries) {
    const url = downloadUrlForEntry(checkpoint, entry);
    if (!url) {
      throw new Error(`Missing signed download URL for ${entry.path} (${entry.sha256}).`);
    }
    const bytes = await api.downloadBlob(url, entry.sha256);
    downloaded.set(entry.path, bytes);
  }

  const lockFiles: Record<string, LockFileEntry> = {};
  const resolvedBookId = checkpoint.bookId ?? bookId;
  const lock: LockFile = {
    schemaVersion: 1,
    bookId: resolvedBookId,
    workspaceId: checkpoint.workspaceId ?? stringFlag(args.flags, "workspace") ?? "default",
    apiUrl: auth.apiUrl,
    baseRevision: checkpoint.revision,
    lastSyncedAt: ctx.now().toISOString(),
    files: lockFiles,
  };
  let meta: BookMeta;
  let agentFiles: string[];

  // The first folder made now (none when the folder was already there), and the files this init adds to a folder that was.
  const madeDir = await mkdir(dir, { recursive: true });
  const added: string[] = [];
  const noteNew = (relPath: string) => {
    // The first part of the path that isn't here yet: a new folder is noted whole.
    const parts = relPath.split("/");
    for (let depth = 1; depth <= parts.length; depth += 1) {
      if (existsSync(path.join(dir, ...parts.slice(0, depth)))) continue;
      added.push(parts.slice(0, depth).join("/"));
      return;
    }
  };

  try {
    for (const entry of entries) {
      const bytes = downloaded.get(entry.path)!;
      noteNew(entry.path);
      const mtimeMs = await writeWorkspaceFile(dir, entry.path, bytes);
      lockFiles[entry.path] = {
        sha256: entry.sha256,
        bytes: entry.bytes,
        contentType: entry.contentType,
        storageId: entry.storageId,
        mtimeMs,
      };
    }

    for (const name of [LOCK_DIR, "AGENTS.md", "CLAUDE.md"]) noteNew(name);
    await writeLock(dir, lock);
    meta = await saveBookMeta(dir, checkpoint, resolvedBookId, auth.apiUrl, ctx.now());
    await saveBookSettings(dir, checkpoint, api);
    await seedRunnerFiles(ctx, dir, lock.workspaceId, lockFiles);
    agentFiles = await writeAgentFiles(dir, { bookId: resolvedBookId, links: meta.links });
  } catch (error) {
    // A copy that could not be finished is taken away again: the folder itself when init made it, else only what init added to it.
    if (madeDir) await rm(madeDir, { recursive: true, force: true }).catch(() => undefined);
    else for (const relPath of added) await rm(path.join(dir, ...relPath.split("/")), { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }

  emitOut(
    ctx,
    jsonMode,
    {
      ok: true,
      bookId: lock.bookId,
      workspaceId: lock.workspaceId,
      apiUrl: lock.apiUrl,
      dir,
      revision: lock.baseRevision,
      fileCount: entries.length,
      agentFiles,
      links: meta.links,
    },
    [
      `Made a local copy of the book in ${dir} (${plural(entries.length, "file")}, version ${lock.baseRevision}).`,
      "AGENTS.md and CLAUDE.md hold the working rules for assistants; they stay here.",
      `See the book in Aldus: ${meta.links.book}`,
    ].join("\n"),
  );
  return 0;
}

type BringIn =
  | { ok: true; remote: CheckpointResponse; downloaded: string[]; removed: string[]; settings: boolean; fileCount: number; links: BookLinks }
  | { ok: false; remote: CheckpointResponse; conflicts: string[] };

/**
 * Brings the local copy up to Aldus's latest version: every file whose bytes differ, those removed
 * in Aldus taken away, the book's settings beside the lock. A file changed here and in Aldus is a
 * conflict, and nothing is touched (unless `force`, which takes Aldus's).
 */
async function bringIn(ctx: Ctx, dir: string, lock: LockFile, api: AldusApiClient, apiUrl: string, force: boolean): Promise<BringIn> {
  const scan = await scanWorkspace(dir, lock);
  const remote = await api.getCheckpoint(lock.bookId);
  const remoteFiles = Object.fromEntries(bookEntries(remote).map((entry) => [entry.path, entry]));

  const localAddedSet = new Set(scan.added.map((f) => f.path));
  const localModifiedSet = new Set(scan.modified.map((f) => f.path));
  const localDeletedSet = new Set(scan.deleted);

  // Detect any dirty local files that would be clobbered or conflicted by pulling remote.
  const conflicts: string[] = [];
  for (const [remotePath, remoteEntry] of Object.entries(remoteFiles)) {
    const localFile = scan.tracked[remotePath];
    if (localFile && localFile.sha256 === remoteEntry.sha256) continue;

    if (localModifiedSet.has(remotePath) || localAddedSet.has(remotePath) || localDeletedSet.has(remotePath)) {
      conflicts.push(remotePath);
    }
  }
  for (const lockedPath of Object.keys(lock.files)) {
    if (!Object.hasOwn(remoteFiles, lockedPath) && localModifiedSet.has(lockedPath)) {
      conflicts.push(lockedPath);
    }
  }

  conflicts.sort();
  if (conflicts.length > 0 && !force) return { ok: false, remote, conflicts };

  // Determine files to download (skip files already matching exact sha256 on disk).
  const toDownload = Object.values(remoteFiles).filter((entry) => {
    const localFile = scan.tracked[entry.path];
    return !localFile || localFile.sha256 !== entry.sha256;
  });

  // Download and SHA-256 verify all changed blobs BEFORE modifying local files.
  const downloaded = new Map<string, Uint8Array>();
  for (const entry of toDownload) {
    const url = downloadUrlForEntry(remote, entry);
    if (!url) {
      throw new Error(`Missing signed download URL for ${entry.path} (${entry.sha256}).`);
    }
    const bytes = await api.downloadBlob(url, entry.sha256);
    downloaded.set(entry.path, bytes);
  }

  const removed: string[] = [];
  for (const lockedPath of Object.keys(lock.files)) {
    if (!Object.hasOwn(remoteFiles, lockedPath)) {
      const safeRel = normalizeRelPath(lockedPath);
      if (safeRel) {
        await rm(path.join(dir, ...safeRel.split("/")), { force: true });
        removed.push(safeRel);
      }
    }
  }

  const nextLockFiles: Record<string, LockFileEntry> = {};
  for (const entry of Object.values(remoteFiles)) {
    const bytes = downloaded.get(entry.path);
    let mtimeMs: number;
    if (bytes) {
      mtimeMs = await writeWorkspaceFile(dir, entry.path, bytes);
    } else {
      mtimeMs = scan.tracked[entry.path]?.mtimeMs ?? lock.files[entry.path]?.mtimeMs ?? Date.now();
    }
    nextLockFiles[entry.path] = {
      sha256: entry.sha256,
      bytes: entry.bytes,
      contentType: entry.contentType,
      storageId: entry.storageId,
      mtimeMs,
    };
  }

  await writeLock(dir, {
    ...lock,
    workspaceId: remote.workspaceId ?? lock.workspaceId,
    baseRevision: remote.revision,
    lastSyncedAt: ctx.now().toISOString(),
    files: nextLockFiles,
  });
  const meta = await saveBookMeta(dir, remote, lock.bookId, apiUrl, ctx.now());
  const settings = await saveBookSettings(dir, remote, api);
  await seedRunnerFiles(ctx, dir, remote.workspaceId ?? lock.workspaceId, nextLockFiles);
  if (!existsSync(path.join(dir, "AGENTS.md"))) {
    await writeAgentFiles(dir, { bookId: lock.bookId, links: meta.links });
  }

  return { ok: true, remote, downloaded: toDownload.map((f) => f.path), removed, settings, fileCount: Object.keys(nextLockFiles).length, links: meta.links };
}

async function cmdPull(args: ParsedArgs, ctx: Ctx): Promise<number> {
  const jsonMode = boolFlag(args.flags, "json");
  const force = boolFlag(args.flags, "force");
  const dir = targetDir(ctx, args.flags);
  const lock = await requireLock(dir);

  const { api, auth } = await apiFor(ctx, lock.apiUrl);
  const brought = await bringIn(ctx, dir, lock, api, auth.apiUrl, force);

  if (!brought.ok) {
    const { conflicts, remote } = brought;
    emitErr(
      ctx,
      jsonMode,
      {
        ok: false,
        conflict: true,
        conflicts,
        baseRevision: lock.baseRevision,
        remoteRevision: remote.revision,
        message: `Aldus has a newer version of ${plural(conflicts.length, "file")} you also changed here: ${conflicts.join(", ")}. Send yours with \`aldus push\` first, or run \`aldus pull --force\` to take Aldus's.`,
      },
      `Aldus has a newer version of ${plural(conflicts.length, "file")} you also changed here:\n${conflicts.map((p) => `  - ${p}`).join("\n")}\nSend yours with \`aldus push\` first, or run \`aldus pull --force\` to take Aldus's.`,
    );
    return 1;
  }

  const { remote, downloaded, removed } = brought;
  emitOut(
    ctx,
    jsonMode,
    {
      ok: true,
      bookId: lock.bookId,
      previousRevision: lock.baseRevision,
      revision: remote.revision,
      downloaded,
      removed,
      fileCount: brought.fileCount,
      links: brought.links,
    },
    remote.revision === lock.baseRevision && downloaded.length === 0 && removed.length === 0
      ? `Already up to date with Aldus (version ${remote.revision}).`
      : `Brought in version ${remote.revision} from Aldus (${plural(downloaded.length, "file")} updated, ${removed.length} removed).`,
  );
  return 0;
}

async function cmdStatus(args: ParsedArgs, ctx: Ctx): Promise<number> {
  const jsonMode = boolFlag(args.flags, "json");
  const checkClean = boolFlag(args.flags, "check-clean");
  const dir = targetDir(ctx, args.flags);
  const lock = await requireLock(dir);
  const scan = await scanWorkspace(dir, lock);
  const refSources = await extractRequiredRefsDetailed(dir, scan.tracked);
  const requiredRefs = [...new Set(refSources.map((item) => item.ref))].sort();
  const missingRefs = findMissingRefs(requiredRefs, scan.tracked);
  const missingSet = new Set(missingRefs);
  const missingDetails = refSources.filter((item) => missingSet.has(item.ref));
  const clean = !scan.dirty && missingRefs.length === 0;
  const runners = await listRunners(ctx.env, lock.apiUrl).catch(() => []);

  const payload = {
    ok: !checkClean || clean,
    bookId: lock.bookId,
    workspaceId: lock.workspaceId,
    baseRevision: lock.baseRevision,
    lastSyncedAt: lock.lastSyncedAt,
    clean,
    dirty: scan.dirty,
    added: scan.added.map((f) => f.path),
    modified: scan.modified.map((f) => f.path),
    deleted: scan.deleted,
    unchangedCount: scan.unchanged.length,
    requiredRefs,
    missingRefs,
    links: await linksOf(dir, lock),
    runner: runners[0]
      ? { running: true, since: runners[0].startedAt, calls: runners[0].calls, pid: runners[0].pid }
      : { running: false },
    ...(clean
      ? {}
      : {
          action:
            missingRefs.length > 0
              ? "Add the missing files (or fix the references), then run `aldus push` before finishing."
              : "Run `aldus push` before finishing.",
        }),
  };

  const lines: string[] = [
    clean
      ? `Everything here is in Aldus (version ${lock.baseRevision}).`
      : `Not everything here is in Aldus yet (last sent: version ${lock.baseRevision}).`,
  ];
  if (scan.added.length > 0) {
    lines.push(`New (${scan.added.length}):`);
    for (const f of scan.added) lines.push(`  + ${f.path}`);
  }
  if (scan.modified.length > 0) {
    lines.push(`Changed (${scan.modified.length}):`);
    for (const f of scan.modified) lines.push(`  ~ ${f.path}`);
  }
  if (scan.deleted.length > 0) {
    lines.push(`Removed (${scan.deleted.length}):`);
    for (const p of scan.deleted) lines.push(`  - ${p}`);
  }
  if (missingDetails.length > 0) {
    lines.push(`Missing files the book points to (${missingRefs.length}):`);
    for (const item of missingDetails) {
      lines.push(`  ! ${item.ref} (named in ${item.from})`);
    }
  }
  if (!clean) {
    lines.push(String(payload.action));
  }
  lines.push(runnerLine(runners));

  emitOut(ctx, jsonMode, payload, lines.join("\n"));

  if (checkClean && !clean) {
    return 2;
  }
  return 0;
}

async function cmdPush(args: ParsedArgs, ctx: Ctx): Promise<number> {
  const jsonMode = boolFlag(args.flags, "json");
  const dir = targetDir(ctx, args.flags);
  const lock = await requireLock(dir);
  const scan = await scanWorkspace(dir, lock);
  const refSources = await extractRequiredRefsDetailed(dir, scan.tracked);
  const requiredRefs = [...new Set(refSources.map((item) => item.ref))].sort();
  const missingRefs = findMissingRefs(requiredRefs, scan.tracked);

  // Guarantee zero broken links locally BEFORE any blob upload or commit!
  if (missingRefs.length > 0) {
    const missingSet = new Set(missingRefs);
    const details = refSources.filter((item) => missingSet.has(item.ref));
    emitErr(
      ctx,
      jsonMode,
      {
        ok: false,
        incomplete: true,
        missingRefs,
        details,
        message: `Nothing was sent: the book points to ${plural(missingRefs.length, "file")} that isn't here (${missingRefs.join(", ")}). Add them or fix the references, then push again, so Aldus never shows a broken book.`,
      },
      `Nothing was sent: the book points to ${plural(missingRefs.length, "file")} that isn't here:\n${details
        .map((d) => `  ! ${d.ref} (named in ${d.from})`)
        .join("\n")}\nAdd them or fix the references, then push again, so Aldus never shows a broken book.`,
    );
    return 1;
  }

  if (!scan.dirty) {
    emitOut(
      ctx,
      jsonMode,
      {
        ok: true,
        noop: true,
        bookId: lock.bookId,
        revision: lock.baseRevision,
        uploaded: 0,
        reused: 0,
        deleted: 0,
      },
      `Nothing new to send: Aldus already has everything here (version ${lock.baseRevision}).`,
    );
    return 0;
  }

  const { api, auth } = await apiFor(ctx, lock.apiUrl);

  const changed = [...scan.added, ...scan.modified];
  const putEntries: CommitCheckpointFile[] = [];
  let uploadedCount = 0;
  let reusedCount = 0;

  if (changed.length > 0) {
    const uploadPlan = await api.getUploadUrls(
      lock.bookId,
      changed.map((f) => ({
        path: f.path,
        sha256: f.sha256,
        bytes: f.bytes,
        contentType: f.contentType,
      })),
    );

    const byPath = new Map(uploadPlan.uploads.map((u) => [u.path, u]));
    const uploadedHashes = new Map<string, string>();

    for (const file of changed) {
      const entry = byPath.get(file.path);
      if (!entry) {
        throw new Error(`Server did not return an upload entry for ${file.path}.`);
      }

      const target = resolveUploadTarget(entry);
      let storageId: string;

      if ("held" in target) {
        storageId = target.held;
        reusedCount += 1;
      } else if (uploadedHashes.has(file.sha256)) {
        storageId = uploadedHashes.get(file.sha256)!;
        reusedCount += 1;
      } else {
        const absPath = path.join(dir, ...file.path.split("/"));
        const source =
          file.bytes > MULTIPART_THRESHOLD_BYTES || target.method === "PARTS"
            ? { filePath: absPath, bytes: file.bytes }
            : new Uint8Array(await readFile(absPath));
        const returnedId = await api.uploadBlob(target, source, file.contentType);
        storageId = returnedId || entry.storageId || `r2:${file.sha256}`;
        uploadedHashes.set(file.sha256, storageId);
        uploadedCount += 1;
      }

      putEntries.push({
        path: file.path,
        sha256: file.sha256,
        bytes: file.bytes,
        contentType: file.contentType,
        storageId,
      });
    }
  }

  const message = stringFlag(args.flags, "message", "m");
  const jobId = stringFlag(args.flags, "job");
  const commitResult = await api.commitCheckpoint(lock.bookId, {
    baseRevision: lock.baseRevision,
    put: putEntries,
    deleted: scan.deleted,
    requiredRefs,
    ...(message ? { message } : {}),
    ...(jobId ? { jobId } : {}),
  });

  if (!commitResult.ok) {
    if ("conflict" in commitResult && commitResult.conflict) {
      const named = (commitResult.conflicts ?? []).map((file) => `  - ${file.label ? `${file.label} (${file.path})` : file.path}`);
      emitErr(
        ctx,
        jsonMode,
        commitResult,
        named.length > 0
          ? `Nothing was sent: these files were changed in Aldus after this copy was pulled:\n${named.join("\n")}\nRun \`aldus pull\`, keep both sets of changes, then \`aldus push\` again.`
          : `Nothing was sent: Aldus has a newer version (${commitResult.currentRevision}) than this copy (${lock.baseRevision}).\nRun \`aldus pull\`, keep both sets of changes, then \`aldus push\` again.`,
      );
      return 1;
    }

    emitErr(
      ctx,
      jsonMode,
      commitResult,
      `Nothing was sent: ${commitResult.message}`,
    );
    return 1;
  }

  const storageByPath = new Map(putEntries.map((p) => [p.path, p.storageId]));
  const nextLockFiles: Record<string, LockFileEntry> = {};
  for (const [relPath, scanned] of Object.entries(scan.tracked)) {
    nextLockFiles[relPath] = {
      sha256: scanned.sha256,
      bytes: scanned.bytes,
      contentType: scanned.contentType,
      storageId: storageByPath.get(relPath) ?? lock.files[relPath]?.storageId ?? `r2:${scanned.sha256}`,
      mtimeMs: scanned.mtimeMs,
    };
  }

  const sentLock: LockFile = {
    ...lock,
    baseRevision: commitResult.revision,
    lastSyncedAt: commitResult.committedAt,
    files: nextLockFiles,
  };
  await writeLock(dir, sentLock);
  await seedRunnerFiles(ctx, dir, lock.workspaceId, nextLockFiles);
  await keepServerEngine(dir, lock.bookId, commitResult.engine?.matenadar).catch(() => undefined);

  // What changed in Aldus meanwhile comes in now: every change here was just sent, so nothing here is lost.
  // Before 0.4.1 the answer only said to pull, after a push whose book Aldus had moved on (its settings, a layout).
  const newer = commitResult.changedSince ?? [];
  let broughtIn: string[] = [];
  let stillNewer = newer;
  if (newer.length > 0) {
    const brought = await bringIn(ctx, dir, sentLock, api, auth.apiUrl, false).catch(() => null);
    if (brought?.ok) {
      broughtIn = [...brought.downloaded, ...brought.removed, ...(brought.settings ? [SETTINGS_REL_PATH] : [])].sort();
      stillNewer = [];
    }
  }
  const links = await linksOf(dir, lock);

  emitOut(
    ctx,
    jsonMode,
    {
      ok: true,
      bookId: lock.bookId,
      revision: commitResult.revision,
      committedAt: commitResult.committedAt,
      put: putEntries.length,
      uploaded: uploadedCount,
      reused: reusedCount,
      deleted: scan.deleted.length,
      fileCount: commitResult.fileCount,
      recorded: commitResult.recorded ?? [],
      changedSince: commitResult.changedSince ?? [],
      broughtIn,
      keptParts: commitResult.keptParts ?? [],
      warnings: commitResult.warnings ?? [],
      links,
    },
    [
      `Sent to Aldus as version ${commitResult.revision}: ${plural(putEntries.length, "file")} new or changed, ${scan.deleted.length} removed.`,
      ...((commitResult.recorded ?? []).length > 0 ? [`In the book now: ${(commitResult.recorded ?? []).map((part) => part.label).join(", ")}.`] : []),
      ...(broughtIn.length > 0 ? [`Brought in Aldus's newer copies of ${plural(broughtIn.length, "file")} (${broughtIn.join(", ")}).`] : []),
      ...(stillNewer.length > 0
        ? [`Aldus has newer copies of ${plural(stillNewer.length, "file")} (${stillNewer.join(", ")}): run \`aldus pull\` before you go on.`]
        : []),
      ...(commitResult.warnings ?? []).map((warning) => `Note: ${warning}`),
      `See it in Aldus: ${links.book}`,
    ].join("\n"),
  );
  return 0;
}

function parsePageList(raw: string | undefined): number[] | undefined {
  if (!raw) return undefined;
  const pages = new Set<number>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const range = trimmed.match(/^(\d+)-(\d+)$/);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      for (let n = Math.min(start, end); n <= Math.max(start, end); n += 1) pages.add(n);
    } else {
      const num = Number(trimmed);
      if (Number.isInteger(num) && num >= 1) pages.add(num);
    }
  }
  return [...pages].sort((a, b) => a - b);
}

async function cmdPagesBuild(args: ParsedArgs, ctx: Ctx): Promise<number> {
  const jsonMode = boolFlag(args.flags, "json");
  const dir = targetDir(ctx, args.flags);
  const dpiRaw = stringFlag(args.flags, "dpi");
  const dpi = dpiRaw ? Number(dpiRaw) : 150;
  if (!Number.isFinite(dpi) || dpi <= 0) {
    emitErr(ctx, jsonMode, { ok: false, error: `Invalid --dpi value: ${dpiRaw}` }, `Invalid --dpi value: ${dpiRaw}`);
    return 1;
  }

  const formatRaw = stringFlag(args.flags, "format") ?? "png";
  if (formatRaw !== "png" && formatRaw !== "svg" && formatRaw !== "both") {
    emitErr(ctx, jsonMode, { ok: false, error: `Invalid --format: ${formatRaw} (expected png, svg, or both)` }, `Invalid --format: ${formatRaw} (expected png, svg, or both)`);
    return 1;
  }

  const trimRaw = stringFlag(args.flags, "trim");
  if (trimRaw && !parseTrim(trimRaw)) {
    const message = `Invalid --trim value: ${trimRaw} (width x height in inches, such as 8.5x11).`;
    emitErr(ctx, jsonMode, { ok: false, error: message }, message);
    return 1;
  }

  const fontDir = stringFlag(args.flags, "font-dir");
  const lock = await readLock(dir).catch(() => null);
  const meta = await readBookMeta(dir);
  const { api, auth } = await apiFor(ctx, stringFlag(args.flags, "api") ?? lock?.apiUrl);
  const result = await buildLocalPages(dir, {
    doc: stringFlag(args.flags, "doc"),
    dpi,
    format: formatRaw,
    bleed: boolFlag(args.flags, "bleed"),
    pages: parsePageList(stringFlag(args.flags, "pages")),
    trim: trimRaw,
    outDir: stringFlag(args.flags, "out"),
    wasmPath: stringFlag(args.flags, "wasm"),
    fontDirs: fontDir ? [fontDir] : undefined,
    apiUrl: auth.apiUrl,
    engine: meta?.engine?.matenadar ?? null,
    env: ctx.env,
    fetch: ctx.fetch,
    // Signed in, Aldus is asked for the font files that have no public source: the families kept for older books, and the author's own.
    aldusFonts: auth.token ? aldusFontsFrom(api, lock?.bookId ?? meta?.bookId ?? null) : null,
  });

  const fromAldus = result.fontsFromAldus ?? [];
  const fromPublic = (result.fontsFetched ?? []).filter((family) => !fromAldus.includes(family));
  const sources = result.fontSources ?? [];
  const sourceWords = (source: FontSource) =>
    source.from === "library"
      ? "Aldus's type library"
      : source.from === "aldus"
        ? `your fonts in Aldus${source.files?.length ? `, ${source.files.join(", ")}` : ""}`
        : source.from === "folder"
          ? `only in this folder, ${(source.files ?? []).join(", ")}`
          : "a stand-in";
  const folderOnly = sources.filter((source) => source.from === "folder");
  const errors = result.diagnostics.filter((d) => d.severity === "error").length;
  const warnings = result.diagnostics.filter((d) => d.severity === "warning").length;

  emitOut(
    ctx,
    jsonMode,
    { ok: true, ...result, ...(meta ? { links: meta.links } : {}) },
    [
      `Laid out ${plural(result.pageCount, "page")} from ${result.doc} into ${path.relative(dir, result.previewDir) || result.previewDir}.`,
      ...(fromAldus.length > 0 ? [`Fetched the font files of ${listOf(fromAldus)} from Aldus; they are kept on this computer.`] : []),
      ...(fromPublic.length > 0 ? [`Fetched the font files of ${listOf(fromPublic)} (Aldus's type library) from their public sources; they are kept on this computer.`] : []),
      ...(sources.length > 0 ? [`Typefaces: ${sources.map((source) => `${source.family} (${sourceWords(source)})`).join("; ")}.`] : []),
      ...(folderOnly.length > 0
        ? [`${listOf(folderOnly.map((source) => source.family))} ${folderOnly.length === 1 ? "is" : "are"} set from this folder's font files, which Aldus's own layout doesn't have: add ${folderOnly.length === 1 ? "it" : "them"} in Aldus (Settings → Fonts) for the pages Aldus lays out to match.`]
        : []),
      ...(result.fontsLeftOut ?? []).map(
        (left) => `Left out ${left.file}: ${listOf(left.families)} ${left.families.length === 1 ? "is one" : "are"} of Aldus's own typefaces, so the type library's faces set ${left.families.length === 1 ? "it" : "them"}, here as in Aldus.`,
      ),
      ...(result.fontNote ? [result.fontNote] : []),
      `Problems: ${plural(errors, "error")}, ${plural(warnings, "warning")}${errors + warnings > 0 ? " (see `aldus look`)" : ""}.`,
      ...(result.skippedEdits > 0
        ? [`${plural(result.skippedEdits, "edit")} kept on the design could not be applied here and ${result.skippedEdits === 1 ? "was" : "were"} left out.`]
        : []),
      ...(result.missingFiles.length > 0 ? [`Missing pictures: ${result.missingFiles.join(", ")}`] : []),
      ...result.pages.map(
        (p) => `  p.${p.page} (${p.side}) ${p.png ?? p.svg ?? ""} [${p.fingerprint.slice(0, 12)}]`,
      ),
    ].join("\n"),
  );
  return 0;
}

async function cmdLook(args: ParsedArgs, ctx: Ctx): Promise<number> {
  const jsonMode = boolFlag(args.flags, "json");
  const dir = targetDir(ctx, args.flags);
  const previewDir = path.resolve(dir, stringFlag(args.flags, "out") ?? path.join("build", "preview"));
  const manifestPath = path.join(previewDir, "manifest.json");

  let manifest: PreviewManifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath, "utf8")) as PreviewManifest;
  } catch {
    emitErr(
      ctx,
      jsonMode,
      { ok: false, error: "No local preview build found. Run `aldus pages build` first." },
      "No local preview build found. Run `aldus pages build` first.",
    );
    return 1;
  }

  const pageArg = args.positionals[1];
  if (pageArg !== undefined) {
    const pageNum = Number(pageArg);
    if (!Number.isInteger(pageNum) || pageNum < 1) {
      emitErr(ctx, jsonMode, { ok: false, error: `Invalid page number: ${pageArg}` }, `Invalid page number: ${pageArg}`);
      return 1;
    }

    const entry = manifest.pages.find((p) => p.page === pageNum);
    if (!entry) {
      emitErr(
        ctx,
        jsonMode,
        { ok: false, error: `Page ${pageNum} was not rendered (available: 1..${manifest.pageCount}).` },
        `Page ${pageNum} was not rendered (available: 1..${manifest.pageCount}).`,
      );
      return 1;
    }

    const pngPath = entry.png ? path.resolve(dir, entry.png) : null;
    const svgPath = entry.svg ? path.resolve(dir, entry.svg) : null;
    const pageDiagnostics = manifest.diagnostics.filter((d) => d.page === pageNum);

    emitOut(
      ctx,
      jsonMode,
      {
        ok: true,
        page: entry.page,
        label: entry.label,
        side: entry.side,
        trim: entry.trim,
        fingerprint: entry.fingerprint,
        pngPath,
        svgPath,
        diagnostics: pageDiagnostics,
        ...(manifest.fontNote ? { fontNote: manifest.fontNote } : {}),
      },
      [
        `Page ${entry.page} (label: ${entry.label}, ${entry.side})`,
        ...(pngPath ? [`PNG: ${pngPath}`] : []),
        ...(svgPath ? [`SVG: ${svgPath}`] : []),
        `Trim: ${entry.trim.w} x ${entry.trim.h} pt`,
        `Fingerprint: ${entry.fingerprint}`,
        ...(manifest.fontNote ? [manifest.fontNote] : []),
        ...(pageDiagnostics.length > 0
          ? [`Diagnostics (${pageDiagnostics.length}):`, ...pageDiagnostics.map((d) => `  [${d.severity}] ${d.code}: ${d.message}`)]
          : []),
      ].join("\n"),
    );
    return 0;
  }

  const pagesWithAbs = manifest.pages.map((p) => ({
    ...p,
    pngPath: p.png ? path.resolve(dir, p.png) : null,
    svgPath: p.svg ? path.resolve(dir, p.svg) : null,
  }));

  emitOut(
    ctx,
    jsonMode,
    {
      ok: true,
      doc: manifest.doc,
      builtAt: manifest.builtAt,
      pageCount: manifest.pageCount,
      pages: pagesWithAbs,
      diagnostics: manifest.diagnostics ?? [],
      ...(manifest.fontNote ? { fontNote: manifest.fontNote } : {}),
    },
    [
      `Preview (${manifest.doc}, ${manifest.pageCount} pages, built ${manifest.builtAt}):`,
      ...pagesWithAbs.map((p) => `  Page ${p.page} (${p.side}): ${p.pngPath ?? p.svgPath ?? "(not rendered)"} [${p.fingerprint.slice(0, 12)}]`),
      ...(manifest.fontNote ? [manifest.fontNote] : []),
      ...((manifest.diagnostics ?? []).length > 0
        ? [
            `Problems (${manifest.diagnostics.length}):`,
            ...manifest.diagnostics.map((d) => `  [${d.severity}] ${typeof d.page === "number" ? `p.${d.page} ` : ""}${d.code}: ${d.message}`),
          ]
        : []),
    ].join("\n"),
  );
  return 0;
}

const BUILD_KINDS = new Set<BuildKind>(["print", "ebook", "cover", "all"]);
const BUILD_POLL_MS = 3_000;
const BUILD_TIMEOUT_S = 30 * 60;
const BUILD_POLL_RETRIES = 5;

const KIND_WORDS: Record<BuildKind, string> = {
  print: "the print file",
  ebook: "the ebook",
  cover: "the cover file",
  all: "the print file, ebook and cover",
};

function describeBuildFiles(status: BuildStatus): string[] {
  return status.files.map((file) => {
    const facts = [
      typeof file.pages === "number" ? plural(file.pages, "page") : null,
      file.bytes ? formatBytes(file.bytes) : null,
    ].filter(Boolean);
    return `  ${file.label || file.kind}${facts.length ? ` (${facts.join(", ")})` : ""}: ${file.url}`;
  });
}

async function cmdFilesMake(args: ParsedArgs, ctx: Ctx): Promise<number> {
  const jsonMode = boolFlag(args.flags, "json");
  const dir = targetDir(ctx, args.flags);
  const kind = (stringFlag(args.flags, "format", "kind") ?? "all") as BuildKind;

  if (!BUILD_KINDS.has(kind)) {
    const message = `Unknown --format "${kind}". Use print, ebook, cover or all.`;
    emitErr(ctx, jsonMode, { ok: false, error: message }, message);
    return 1;
  }

  const timeoutRaw = stringFlag(args.flags, "timeout");
  const timeoutS = timeoutRaw ? Number(timeoutRaw) : BUILD_TIMEOUT_S;
  if (!Number.isFinite(timeoutS) || timeoutS <= 0) {
    const message = `Invalid --timeout value: ${timeoutRaw}`;
    emitErr(ctx, jsonMode, { ok: false, error: message }, message);
    return 1;
  }

  const lock = await requireLock(dir);
  const links = await linksOf(dir, lock);
  const scan = await scanWorkspace(dir, lock);
  const refSources = await extractRequiredRefsDetailed(dir, scan.tracked);
  const missingRefs = findMissingRefs([...new Set(refSources.map((item) => item.ref))], scan.tracked);

  // Warn, don't block: Aldus makes the files from what it has; say what's left out.
  const localWarnings: string[] = [];
  if (scan.dirty) {
    localWarnings.push(
      `Changes here aren't in Aldus yet (${plural(scan.added.length + scan.modified.length + scan.deleted.length, "file")}), so these files are made from version ${lock.baseRevision}. Run \`aldus push\` and make them again to include them.`,
    );
  }
  if (missingRefs.length > 0) {
    localWarnings.push(`The book points to ${plural(missingRefs.length, "file")} that isn't here: ${missingRefs.join(", ")}.`);
  }
  if (!jsonMode) {
    for (const warning of localWarnings) ctx.stderr(`Warning: ${warning}\n`);
  }

  const { api } = await apiFor(ctx, lock.apiUrl);
  const started = await api.startBuild(lock.bookId, { kind, revision: lock.baseRevision });
  const bookUrl = started.bookUrl || links.publish;

  if (boolFlag(args.flags, "no-wait")) {
    emitOut(
      ctx,
      jsonMode,
      { ok: true, buildId: started.buildId, state: started.state, statusUrl: started.statusUrl, bookUrl, revision: lock.baseRevision, warnings: localWarnings },
      `Aldus is making ${KIND_WORDS[kind]} from version ${lock.baseRevision}. Follow it in Aldus: ${bookUrl}`,
    );
    return 0;
  }

  if (!jsonMode) ctx.stderr(`Aldus is making ${KIND_WORDS[kind]} from version ${lock.baseRevision}…\n`);

  const maxPolls = Math.max(1, Math.ceil((timeoutS * 1000) / BUILD_POLL_MS));
  let status: BuildStatus | null = null;
  let lastState: string = started.state;
  let failures = 0;

  for (let poll = 0; poll < maxPolls; poll += 1) {
    await ctx.sleep(BUILD_POLL_MS);
    try {
      status = await api.getBuild(lock.bookId, started.buildId);
      failures = 0;
    } catch (error) {
      const retriable = !(error instanceof AldusApiError) || error.status >= 500 || error.status === 429;
      failures += 1;
      if (!retriable || failures > BUILD_POLL_RETRIES) throw error;
      continue;
    }
    if (!jsonMode && status.state !== lastState && status.state === "working") {
      ctx.stderr("Working on it…\n");
    }
    lastState = status.state;
    if (status.state === "done" || status.state === "failed") break;
  }

  const finalUrl = status?.bookUrl || bookUrl;
  const warnings = [...localWarnings, ...(status?.warnings ?? [])];

  if (!status || (status.state !== "done" && status.state !== "failed")) {
    const message = `Aldus is still making the files. They'll appear in Aldus when ready: ${finalUrl}`;
    emitErr(
      ctx,
      jsonMode,
      { ok: false, buildId: started.buildId, state: status?.state ?? started.state, timedOut: true, bookUrl: finalUrl, warnings, message },
      message,
    );
    return 1;
  }

  if (status.state === "failed") {
    const message = `Aldus couldn't make the files${status.message ? `: ${status.message}` : "."}`;
    emitErr(
      ctx,
      jsonMode,
      { ok: false, buildId: status.buildId, state: "failed", files: status.files, warnings, message, bookUrl: finalUrl },
      [message, ...warnings.map((w) => `Warning: ${w}`), `See the book in Aldus: ${finalUrl}`].join("\n"),
    );
    return 1;
  }

  emitOut(
    ctx,
    jsonMode,
    {
      ok: true,
      buildId: status.buildId,
      state: "done",
      kind,
      revision: lock.baseRevision,
      files: status.files,
      warnings,
      ...(status.message ? { message: status.message } : {}),
      bookUrl: finalUrl,
    },
    [
      status.files.length > 0 ? `Ready (from version ${lock.baseRevision}):` : "Aldus finished, but made no files.",
      ...describeBuildFiles(status),
      ...(status.warnings ?? []).map((w) => `Warning: ${w}`),
      `See them in Aldus: ${finalUrl}`,
    ].join("\n"),
  );
  return 0;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

function durationText(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return `${Math.max(1, Math.round(ms / 1000))} seconds`;
  if (minutes < 90) return plural(minutes, "minute");
  return plural(Math.round(minutes / 60), "hour");
}

/** One line for an author about what the runner just did; null for what needs no line. */
function runnerEventLine(event: RunnerEvent): { text: string; problem: boolean } | null {
  switch (event.event) {
    case "ready":
      return { text: `This computer is doing Aldus's heavy work for ${event.who}. Leave this running; stop it with Ctrl-C.`, problem: false };
    case "call":
      if (event.outcome === "done") return { text: `${event.command} · ${seconds(event.ms)}`, problem: false };
      if (event.outcome === "stopped") return { text: `${event.command} · stopped after ${seconds(event.ms)} (${event.error ?? "Aldus stopped waiting for it"})`, problem: false };
      if (event.outcome === "refused") return { text: `${event.command} · refused: ${event.error ?? "not something this runner does"}`, problem: true };
      return { text: `${event.command} · failed after ${seconds(event.ms)}: ${event.error ?? "no reason given"}`, problem: true };
    case "problem":
      return { text: event.message, problem: true };
    case "note":
      return { text: event.message, problem: false };
    case "already":
      return {
        text: `A runner is already doing Aldus's heavy work on this computer (since ${sinceText(event.since)}, ${plural(event.calls, "call")}). Stop it with \`aldus runner --stop\`.`,
        problem: false,
      };
    case "stopped":
      if (event.reason === "signal") return { text: "Stopped. Aldus's own machine does the heavy work now.", problem: false };
      if (event.reason === "idle") return { text: "No work came for a while, so this computer stopped doing Aldus's heavy work. Start it again with `aldus runner`.", problem: false };
      return null;
  }
}

async function cmdRunner(args: ParsedArgs, ctx: Ctx): Promise<number> {
  const jsonMode = boolFlag(args.flags, "json");
  const quiet = boolFlag(args.flags, "quiet", "q");
  const apiFlag = stringFlag(args.flags, "api");
  const onlyApi = apiFlag ? normalizeApiUrl(apiFlag) : undefined;
  const shown = (state: RunnerState) => ({
    pid: state.pid,
    apiUrl: state.apiUrl,
    workspaceId: state.workspaceId,
    who: state.who,
    ready: state.ready,
    since: state.startedAt,
    calls: state.calls,
    failed: state.failed,
    lastCallAt: state.lastCallAt,
  });

  if (boolFlag(args.flags, "status")) {
    const runners = await listRunners(ctx.env, onlyApi);
    emitOut(ctx, jsonMode, { ok: true, running: runners.length > 0, runners: runners.map(shown) }, runnerLine(runners));
    return 0;
  }

  if (boolFlag(args.flags, "stop")) {
    const stopped = await stopRunners(ctx.env, onlyApi);
    emitOut(
      ctx,
      jsonMode,
      { ok: true, stopped: stopped.length, runners: stopped.map(shown) },
      stopped.length > 0
        ? "Stopped the runner on this computer. Aldus's own machine does the heavy work now."
        : "No runner is running on this computer.",
    );
    return 0;
  }

  const parallelRaw = stringFlag(args.flags, "parallel");
  const parallel = parallelRaw ? Number(parallelRaw) : DEFAULT_PARALLEL;
  if (!Number.isInteger(parallel) || parallel < 1 || parallel > 16) {
    const message = `Invalid --parallel value: ${parallelRaw} (a whole number from 1 to 16).`;
    emitErr(ctx, jsonMode, { ok: false, error: message }, message);
    return 1;
  }

  const { api, auth } = await apiFor(ctx, apiFlag);
  if (!auth.token) {
    emitErr(ctx, jsonMode, { ok: false, error: "not_signed_in", message: RUNNER_NOT_SIGNED_IN }, RUNNER_NOT_SIGNED_IN);
    return 1;
  }

  const emit = (event: RunnerEvent) => {
    // One JSON object a line, as they happen.
    if (jsonMode) {
      ctx.stdout(`${JSON.stringify(event)}\n`);
      return;
    }
    const line = runnerEventLine(event);
    if (!line) return;
    if (line.problem && (quiet || event.event === "problem")) ctx.stderr(`${line.text}\n`);
    else if (!quiet) ctx.stdout(`${line.text}\n`);
  };

  const controller = new AbortController();
  const onSignal = () => controller.abort();
  if (ctx.signal) {
    if (ctx.signal.aborted) controller.abort();
    else ctx.signal.addEventListener("abort", onSignal, { once: true });
  } else {
    // A second Ctrl-C ends the process at once.
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  }

  try {
    return await runRunner({
      api,
      apiUrl: auth.apiUrl,
      env: ctx.env,
      cwd: ctx.cwd,
      fetch: ctx.fetch,
      sleep: ctx.sleep,
      signal: controller.signal,
      emit,
      once: boolFlag(args.flags, "once"),
      parallel,
    });
  } catch (error) {
    // A sign-in that has ended leaves an assistant where no sign-in does: the same advice.
    if (!(error instanceof AldusApiError) || error.status !== 401) throw error;
    emitErr(ctx, jsonMode, { ok: false, error: "not_signed_in", message: RUNNER_SIGN_IN_ENDED }, RUNNER_SIGN_IN_ENDED);
    return 1;
  } finally {
    ctx.signal?.removeEventListener("abort", onSignal);
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

function describeMe(me: CliMe): string {
  const name = me.user.name?.trim();
  const email = me.user.email?.trim();
  return name && email ? `${name} (${email})` : name || email || me.user.id;
}

async function cmdLogin(args: ParsedArgs, ctx: Ctx): Promise<number> {
  const jsonMode = boolFlag(args.flags, "json");
  const apiUrl = normalizeApiUrl(stringFlag(args.flags, "api") ?? (ctx.env.ALDUS_API_URL?.trim() || DEFAULT_API_URL));
  const token = stringFlag(args.flags, "token");

  let method: "token" | "browser" | "device" = "token";
  let savedPath: string;
  if (token) {
    // A token from elsewhere (CI, tests): kept as is, never refreshed.
    savedPath = await saveCredentials(
      { apiUrl, token, expiresAt: stringFlag(args.flags, "expires-at") ?? null },
      { env: ctx.env },
    );
  } else {
    const result = await login({
      apiUrl,
      device: boolFlag(args.flags, "device"),
      env: ctx.env,
      fetch: ctx.fetch,
      now: ctx.now,
      sleep: ctx.sleep,
      say: (text) => ctx.stderr(`${text}\n`),
      open: ctx.openBrowser,
      canOpen: boolFlag(args.flags, "no-browser") ? false : ctx.canOpenBrowser,
    });
    method = result.method;
    savedPath = result.credentialsPath;
  }

  const { api } = await apiFor(ctx, apiUrl);
  const me = await api.getMe().catch(() => null);

  emitOut(
    ctx,
    jsonMode,
    { ok: true, apiUrl, method, credentialsPath: savedPath, user: me?.user ?? null, workspaceId: me?.workspaceId ?? null },
    me ? `Signed in to Aldus as ${describeMe(me)}.` : `Signed in to Aldus (${apiUrl}).`,
  );
  return 0;
}

async function cmdLogout(args: ParsedArgs, ctx: Ctx): Promise<number> {
  const jsonMode = boolFlag(args.flags, "json");
  const target = credentialsPath({ env: ctx.env });
  const auth = await resolveAuth({ env: ctx.env, now: ctx.now() });
  const creds = auth.credentials;
  let revoked = false;

  if (creds?.revocationEndpoint && creds.clientId) {
    const revokeOne = (token: string, hint: "access_token" | "refresh_token") =>
      revokeToken({ revocationEndpoint: creds.revocationEndpoint!, clientId: creds.clientId!, token, hint }, ctx.fetch);
    const results = await Promise.all([
      ...(creds.refreshToken ? [revokeOne(creds.refreshToken, "refresh_token")] : []),
      revokeOne(creds.token, "access_token"),
    ]);
    revoked = results.some(Boolean);
  }
  await clearCredentials({ env: ctx.env });

  const envStillSet = Boolean(ctx.env.ALDUS_TOKEN?.trim());
  emitOut(
    ctx,
    jsonMode,
    { ok: true, cleared: true, revoked, credentialsPath: target, envTokenStillSet: envStillSet },
    [
      creds ? "Signed out of Aldus on this computer." : "You weren't signed in on this computer.",
      ...(envStillSet ? ["ALDUS_TOKEN is still set in this shell; unset it to sign out fully."] : []),
    ].join("\n"),
  );
  return 0;
}

async function cmdWhoami(args: ParsedArgs, ctx: Ctx): Promise<number> {
  const jsonMode = boolFlag(args.flags, "json");
  const { api, auth } = await apiFor(ctx, stringFlag(args.flags, "api"));

  if (!auth.token) {
    emitOut(
      ctx,
      jsonMode,
      { ok: false, authenticated: false, apiUrl: auth.apiUrl, source: "none" },
      "You're not signed in to Aldus. Run `aldus login`.",
    );
    return 1;
  }

  try {
    const me = await api.getMe();
    emitOut(
      ctx,
      jsonMode,
      {
        ok: true,
        authenticated: true,
        apiUrl: auth.apiUrl,
        source: auth.source,
        user: me.user,
        workspaceId: me.workspaceId,
        ...(me.isAdmin !== undefined ? { isAdmin: me.isAdmin } : {}),
        ...(me.bookId ? { bookId: me.bookId } : {}),
      },
      `Signed in to Aldus as ${describeMe(me)}${auth.source === "env" ? " (from ALDUS_TOKEN)" : ""}.`,
    );
    return 0;
  } catch (error) {
    if (error instanceof AldusApiError && (error.status === 401 || error.status === 403)) {
      const message =
        error.status === 401
          ? "Your sign-in to Aldus has ended. Run `aldus login`."
          : error.message || "This account can't use Aldus Studio.";
      emitOut(ctx, jsonMode, { ok: false, authenticated: false, apiUrl: auth.apiUrl, source: auth.source, message }, message);
      return 1;
    }
    const reason = error instanceof Error ? error.message : String(error);
    emitOut(
      ctx,
      jsonMode,
      { ok: true, authenticated: true, verified: false, apiUrl: auth.apiUrl, source: auth.source, message: reason },
      `Signed in to ${auth.apiUrl}, but couldn't check with Aldus right now (${reason}).`,
    );
    return 0;
  }
}

function cmdVersion(args: ParsedArgs, ctx: Ctx): number {
  const jsonMode = boolFlag(args.flags, "json");
  emitOut(
    ctx,
    jsonMode,
    {
      name: PACKAGE_NAME,
      version: CLI_VERSION,
      matenadarRevision: MATENADAR_WASM_REVISION,
      node: process.version,
    },
    `${PACKAGE_NAME} v${CLI_VERSION} (layout engine ${MATENADAR_WASM_REVISION.slice(0, 12)}, node ${process.version})`,
  );
  return 0;
}

/** Main CLI entrypoint (`aldus <command> ...`). Returns POSIX exit code. */
export async function runCli(argv: readonly string[], context: CliContext = {}): Promise<number> {
  const ctx = resolveCtx(context);
  const args = parseArgs(argv);
  const jsonMode = boolFlag(args.flags, "json");
  const cmd = args.positionals[0];

  const wantsHelp = cmd === "help" || boolFlag(args.flags, "help", "h");

  // `aldus --version` names no command: asked before the help that an empty command gets.
  if (!wantsHelp && (cmd === "version" || boolFlag(args.flags, "version", "v", "V"))) {
    return cmdVersion(args, ctx);
  }

  if (!cmd || wantsHelp) {
    emitOut(ctx, jsonMode, { ok: true, ...HELP_JSON }, HELP_TEXT);
    return 0;
  }

  try {
    switch (cmd) {
      case "login":
        return await cmdLogin(args, ctx);
      case "logout":
        return await cmdLogout(args, ctx);
      case "whoami":
        return await cmdWhoami(args, ctx);
      case "init":
        return await cmdInit(args, ctx);
      case "pull":
        return await cmdPull(args, ctx);
      case "status":
        return await cmdStatus(args, ctx);
      case "push":
        return await cmdPush(args, ctx);
      case "look":
        return await cmdLook(args, ctx);
      case "runner":
        return await cmdRunner(args, ctx);
      case "pages": {
        const sub = args.positionals[1];
        if (sub === "build") return await cmdPagesBuild(args, ctx);
        emitErr(ctx, jsonMode, { ok: false, error: `Unknown pages subcommand: ${sub ?? "(none)"}. Expected: build` }, `Unknown pages subcommand: ${sub ?? "(none)"}. Usage: aldus pages build [--doc <path>] [--dpi <n>] [--trim <width>x<height>]`);
        return 1;
      }
      case "files": {
        const sub = args.positionals[1];
        if (sub === "make") return await cmdFilesMake(args, ctx);
        emitErr(ctx, jsonMode, { ok: false, error: `Unknown files subcommand: ${sub ?? "(none)"}. Expected: make` }, `Unknown files subcommand: ${sub ?? "(none)"}. Usage: aldus files make [--format print|ebook|cover|all]`);
        return 1;
      }
      default:
        emitErr(ctx, jsonMode, { ok: false, error: `Unknown command: ${cmd}` }, `Unknown command: ${cmd}\nRun \`aldus --help\` for usage.`);
        return 1;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof AldusApiError && error.status === 401) {
      const text = "Your sign-in to Aldus has ended. Run `aldus login` and try again.";
      emitErr(ctx, jsonMode, { ok: false, error: "not_signed_in", message: text }, text);
      return 1;
    }
    const code = error instanceof OAuthError ? error.code : undefined;
    emitErr(ctx, jsonMode, { ok: false, error: message, ...(code ? { code } : {}) }, `Error: ${message}`);
    return 1;
  }
}
