import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { afterAll, afterEach, describe, expect, it } from "vitest";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

import { agentsMarkdown, NO_LEAK_RULE } from "./agents.js";
import {
  AldusApiClient,
  type BuildKind,
  type BuildStatus,
  type CheckpointFileEntry,
  type CommitCheckpointInput,
  type UploadUrlRequestFile,
} from "./api.js";
import { clearCredentials, DEFAULT_API_URL, loadCredentials, resolveAuth, saveCredentials } from "./auth.js";
import { type CliContext, runCli } from "./commands.js";
import { ensureClient, KNOWN_CLIENTS, knownClient } from "./oauth.js";
import { CLI_VERSION, PACKAGE_NAME } from "./version.js";
import {
  extractRequiredRefs,
  isIgnoredPath,
  readLock,
  scanWorkspace,
  sha256Hex,
} from "./lock.js";
import { runnerFilesDir } from "./file-cache.js";
import { buildLocalPages, engineWasmOptions, fontCacheDir, MATENADAR_WASM_SHORT_REV, resolveWasmPath, wasmCachePath } from "./wasm.js";

const execFileAsync = promisify(execFile);

/** The tests' own `~/.aldus`: no command here reads or writes the real one. */
const TEST_HOME = mkdtempSync(path.join(os.tmpdir(), "aldus-cli-home-"));

afterAll(() => {
  rmSync(TEST_HOME, { recursive: true, force: true });
});

const tempDirs: string[] = [];

async function makeTempDir(prefix = "aldus-cli-test-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

type MockServerBook = {
  bookId: string;
  workspaceId: string;
  revision: number;
  committedAt: string | null;
  files: Record<string, CheckpointFileEntry>;
};

/**
 * Deterministic in-memory mock of the Aldus Checkpoint + R2 CAS + Machine Build HTTP API.
 */
function createMockAldusServer(options: {
  bookId?: string;
  workspaceId?: string;
  initialFiles?: Record<string, { content: string | Uint8Array; contentType: string }>;
  preseededCas?: Uint8Array[];
  corruptDownloadPath?: string;
  /** Extra fields on the checkpoint answer (engine, links). */
  checkpointExtras?: Record<string, unknown>;
  /** Extra fields on a commit's answer (the engine), read at each commit. */
  commitExtras?: Record<string, unknown>;
  /** The states a build goes through on each GET, ending in its last one. */
  buildStates?: BuildStatus["state"][];
} = {}) {
  const apiUrl = "https://mock.aldus.ink";
  const bookId = options.bookId ?? "book_test_01";
  const workspaceId = options.workspaceId ?? "ws_test_01";
  const cas = new Map<string, Uint8Array>();

  for (const blob of options.preseededCas ?? []) {
    cas.set(sha256Hex(blob), blob);
  }

  const initialEntries: Record<string, CheckpointFileEntry> = {};
  for (const [filePath, spec] of Object.entries(options.initialFiles ?? {})) {
    const bytes = typeof spec.content === "string" ? new TextEncoder().encode(spec.content) : spec.content;
    const digest = sha256Hex(bytes);
    cas.set(digest, bytes);
    initialEntries[filePath] = {
      path: filePath,
      sha256: digest,
      bytes: bytes.byteLength,
      contentType: spec.contentType,
      storageId: `r2:${digest}`,
      at: "2026-11-26T00:00:00.000Z",
    };
  }

  const book: MockServerBook = {
    bookId,
    workspaceId,
    revision: 0,
    committedAt: null,
    files: initialEntries,
  };

  const uploadedBlobs: { sha256: string; bytes: number; contentType: string }[] = [];
  const cloudBuilds: { bookId: string; kind: BuildKind; revision?: number }[] = [];
  const buildPolls = new Map<string, number>();
  const commitCalls: CommitCheckpointInput[] = [];
  let corruptPath = options.corruptDownloadPath ?? null;

  const fetchMock: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const parsed = new URL(url);

    // Signed blob download
    if (parsed.pathname.startsWith("/blobs/download/")) {
      const sha = parsed.pathname.slice("/blobs/download/".length);
      const filePath = parsed.searchParams.get("path");
      if (corruptPath && filePath === corruptPath) {
        return new Response(new TextEncoder().encode("CORRUPTED-BYTES"), { status: 200 });
      }
      const bytes = cas.get(sha);
      if (!bytes) return new Response("not found", { status: 404 });
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      return new Response(copy, { status: 200 });
    }

    // Signed blob PUT upload
    if (parsed.pathname.startsWith("/blobs/upload/") && method === "PUT") {
      const sha = parsed.pathname.slice("/blobs/upload/".length);
      const buf = init?.body instanceof Uint8Array
        ? init.body
        : new Uint8Array(await new Response(init?.body ?? null).arrayBuffer());
      const contentType =
        (init?.headers && !Array.isArray(init.headers) && !(init.headers instanceof Headers)
          ? (init.headers as Record<string, string>)["content-type"]
          : "application/octet-stream") ?? "application/octet-stream";
      cas.set(sha, new Uint8Array(buf));
      uploadedBlobs.push({ sha256: sha, bytes: buf.byteLength, contentType });
      return new Response(null, { status: 204 });
    }

    // GET checkpoint
    if (parsed.pathname === `/api/books/${bookId}/checkpoint` && method === "GET") {
      const filesWithUrls: Record<string, CheckpointFileEntry> = {};
      for (const [filePath, entry] of Object.entries(book.files)) {
        filesWithUrls[filePath] = {
          ...entry,
          downloadUrl: `${apiUrl}/blobs/download/${entry.sha256}?path=${encodeURIComponent(filePath)}`,
        };
      }
      return Response.json({
        bookId: book.bookId,
        workspaceId: book.workspaceId,
        revision: book.revision,
        committedAt: book.committedAt,
        message: null,
        by: "user_test",
        jobId: null,
        files: filesWithUrls,
        ...(options.checkpointExtras ?? {}),
      });
    }

    // POST upload-urls
    if (parsed.pathname === `/api/books/${bookId}/checkpoint/upload-urls` && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { files: UploadUrlRequestFile[] };
      const uploads = body.files.map((f) => {
        const storageId = `r2:${f.sha256}`;
        if (cas.has(f.sha256)) {
          return {
            path: f.path,
            sha256: f.sha256,
            storageId,
            present: true,
            target: { held: storageId },
          };
        }
        return {
          path: f.path,
          sha256: f.sha256,
          storageId,
          present: false,
          target: {
            method: "PUT",
            url: `${apiUrl}/blobs/upload/${f.sha256}`,
            storageId,
            headers: { "content-type": f.contentType },
          },
        };
      });
      return Response.json({ uploads });
    }

    // POST commit
    if (parsed.pathname === `/api/books/${bookId}/checkpoint/commit` && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as CommitCheckpointInput;
      commitCalls.push(body);

      // Files Aldus changed by itself since the push's base, as the real one does (its settings, a layout): a push that
      // doesn't touch them goes through, and is told of them.
      const movedOnSince = [...movedOn.entries()].filter(([, rev]) => rev > body.baseRevision).map(([filePath]) => filePath);
      const quietlyBehind =
        body.baseRevision < book.revision &&
        movedOnSince.length > 0 &&
        book.revision - body.baseRevision === new Set([...movedOn.entries()].filter(([, rev]) => rev > body.baseRevision).map(([, rev]) => rev)).size &&
        !body.put.some((file) => movedOnSince.includes(file.path));
      if (body.baseRevision !== book.revision && !quietlyBehind) {
        return Response.json(
          {
            ok: false,
            conflict: true,
            currentRevision: book.revision,
            committedAt: book.committedAt,
            files: book.files,
            message: `Checkpoint conflict: local base revision ${body.baseRevision} is behind server revision ${book.revision}. Pull and rebase first.`,
          },
          { status: 409 },
        );
      }

      const nextFiles: Record<string, CheckpointFileEntry> = { ...book.files };
      for (const removed of body.deleted ?? []) {
        delete nextFiles[removed];
      }
      const at = "2026-11-26T12:00:00.000Z";
      for (const entry of body.put) {
        nextFiles[entry.path] = { ...entry, at };
      }

      const missingRefs = (body.requiredRefs ?? []).filter((ref) => !Object.hasOwn(nextFiles, ref));
      if (missingRefs.length > 0) {
        return Response.json(
          {
            ok: false,
            incomplete: true,
            missingRefs,
            message: `Checkpoint refused: ${missingRefs.length} referenced file(s) missing from commit (${missingRefs.join(", ")}).`,
          },
          { status: 422 },
        );
      }

      book.revision += 1;
      book.committedAt = at;
      book.files = nextFiles;

      return Response.json({
        ok: true,
        revision: book.revision,
        committedAt: at,
        put: body.put.length,
        deleted: (body.deleted ?? []).length,
        fileCount: Object.keys(nextFiles).length,
        ...(quietlyBehind ? { changedSince: movedOnSince.sort() } : {}),
        ...(options.commitExtras ?? {}),
      });
    }

    // POST builds (202)
    if (parsed.pathname === `/api/books/${bookId}/builds` && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { kind: BuildKind; revision?: number };
      cloudBuilds.push({ bookId, kind: body.kind, revision: body.revision });
      const buildId = `bld_${body.kind}_rev${body.revision}`;
      return Response.json(
        {
          ok: true,
          buildId,
          state: "queued",
          statusUrl: `${apiUrl}/api/books/${bookId}/builds/${buildId}`,
          bookUrl: `${apiUrl}/books/${bookId}/publish`,
        },
        { status: 202 },
      );
    }

    // GET one build: walks through options.buildStates
    const buildMatch = parsed.pathname.match(new RegExp(`^/api/books/${bookId}/builds/([^/]+)$`));
    if (buildMatch && method === "GET") {
      const buildId = decodeURIComponent(buildMatch[1]!);
      const states = options.buildStates ?? ["working", "done"];
      const n = buildPolls.get(buildId) ?? 0;
      buildPolls.set(buildId, n + 1);
      const state = states[Math.min(n, states.length - 1)]!;
      const revision = Number(buildId.split("_rev")[1]);
      return Response.json({
        ok: true,
        buildId,
        state,
        files:
          state === "done"
            ? [
                { kind: "print", label: "Print interior", url: `${apiUrl}/files/${bookId}/rev-${revision}/interior.pdf`, bytes: 4_300_000, pages: 212 },
                { kind: "ebook", label: "Ebook", url: `${apiUrl}/files/${bookId}/rev-${revision}/book.epub`, bytes: 900_000 },
              ]
            : [],
        warnings: state === "done" ? ["The cover's spine text is close to the fold."] : [],
        ...(state === "failed" ? { message: "The interior has no pages yet." } : {}),
        bookUrl: `${apiUrl}/books/${bookId}/publish`,
      });
    }

    return new Response(`Unhandled mock route: ${method} ${url}`, { status: 404 });
  };

  /** Aldus changing files by itself (a revision of its own, as when the book's settings change): a push on an older base still goes through. */
  const movedOn = new Map<string, number>();
  function serverMovesOn(updates: Record<string, { content: string | Uint8Array; contentType: string } | null>) {
    serverAdvance(updates);
    for (const filePath of Object.keys(updates)) movedOn.set(filePath, book.revision);
  }

  /** Helper to mutate server state directly (simulating another contributor pushing a revision). */
  function serverAdvance(
    updates: Record<string, { content: string | Uint8Array; contentType: string } | null>,
  ) {
    const at = "2026-11-26T12:30:00.000Z";
    for (const [filePath, spec] of Object.entries(updates)) {
      if (spec === null) {
        delete book.files[filePath];
      } else {
        const bytes = typeof spec.content === "string" ? new TextEncoder().encode(spec.content) : spec.content;
        const digest = sha256Hex(bytes);
        cas.set(digest, bytes);
        book.files[filePath] = {
          path: filePath,
          sha256: digest,
          bytes: bytes.byteLength,
          contentType: spec.contentType,
          storageId: `r2:${digest}`,
          at,
        };
      }
    }
    book.revision += 1;
    book.committedAt = at;
  }

  return {
    apiUrl,
    bookId,
    book,
    cas,
    uploadedBlobs,
    cloudBuilds,
    commitCalls,
    fetch: fetchMock,
    buildPolls,
    serverAdvance,
    serverMovesOn,
    setCorruptDownloadPath(p: string | null) {
      corruptPath = p;
    },
  };
}

async function execCli(
  argv: string[],
  options: { cwd: string; fetch?: typeof fetch; env?: NodeJS.ProcessEnv; now?: () => Date } & Pick<CliContext, "openBrowser" | "canOpenBrowser">,
) {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, {
    cwd: options.cwd,
    fetch: options.fetch,
    env: options.env ?? { ALDUS_TOKEN: "tok_test_123", ALDUS_HOME: TEST_HOME },
    sleep: async () => undefined,
    openBrowser: options.openBrowser,
    canOpenBrowser: options.canOpenBrowser,
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
    now: options.now ?? (() => new Date("2026-11-26T12:00:00.000Z")),
  });
  return { code, stdout, stderr };
}

describe("@askaldus/cli local-first workflow", () => {
  it("runs init -> status -> missing ref blocks push -> add image -> push uploads only missing blobs -> check-clean passes", async () => {
    const dir = await makeTempDir();
    const cachedImageBytes = new TextEncoder().encode("ALREADY-IN-CAS-PNG-BYTES");
    const newImageBytes = new TextEncoder().encode("NEW-DIAGRAM-PNG-BYTES");

    const server = createMockAldusServer({
      initialFiles: {
        "manuscript/ch01.md": { content: "# Chapter 1\n\nInitial draft.\n", contentType: "text/markdown" },
      },
      preseededCas: [cachedImageBytes],
    });

    // 1. init
    const initRes = await execCli(
      ["init", server.bookId, "--api", server.apiUrl, "--json"],
      { cwd: dir, fetch: server.fetch },
    );
    expect(initRes.code).toBe(0);
    expect(JSON.parse(initRes.stdout)).toMatchObject({
      ok: true,
      bookId: server.bookId,
      revision: 0,
      fileCount: 1,
    });

    // Clean right after init
    const cleanInit = await execCli(["status", "--check-clean"], { cwd: dir, fetch: server.fetch });
    expect(cleanInit.code).toBe(0);

    // 2. Edit chapter 1 to reference two local images (one missing, one we will add with CAS-held bytes)
    await writeFile(
      path.join(dir, "manuscript", "ch01.md"),
      '# Chapter 1\n\n![Diagram 1](art/diagram-01.png)\n\n<img src="art/cached-logo.png" />\n',
      "utf8",
    );

    // status --check-clean MUST exit 2 with actionable instructions
    const dirtyStatus = await execCli(["status", "--check-clean"], { cwd: dir, fetch: server.fetch });
    expect(dirtyStatus.code).toBe(2);
    expect(dirtyStatus.stdout).toContain("then run `aldus push` before finishing.");
    expect(dirtyStatus.stdout).toContain("art/diagram-01.png");

    // 3. push MUST fail locally before any blob upload or commit while referenced images are missing
    const blockedPush = await execCli(["push", "-m", "Draft ch01"], { cwd: dir, fetch: server.fetch });
    expect(blockedPush.code).toBe(1);
    expect(blockedPush.stderr).toContain("art/diagram-01.png");
    expect(server.uploadedBlobs).toHaveLength(0);
    expect(server.commitCalls).toHaveLength(0);

    // 4. Add both referenced images: one brand new, one whose bytes are ALREADY present in server CAS
    await mkdir(path.join(dir, "art"), { recursive: true });
    await writeFile(path.join(dir, "art", "diagram-01.png"), newImageBytes);
    await writeFile(path.join(dir, "art", "cached-logo.png"), cachedImageBytes);

    // 5. push uploads ONLY missing blobs (ch01.md + diagram-01.png), skips cached-logo.png, commits revision 1
    const pushRes = await execCli(
      ["push", "-m", "Add diagrams to chapter 1", "--job", "job_42", "--json"],
      { cwd: dir, fetch: server.fetch },
    );
    expect(pushRes.code).toBe(0);
    const pushJson = JSON.parse(pushRes.stdout);
    expect(pushJson).toMatchObject({
      ok: true,
      revision: 1,
      put: 3,
      uploaded: 2,
      reused: 1,
      deleted: 0,
      fileCount: 3,
    });

    // Verify cached-logo.png was NOT re-uploaded
    const uploadedShas = server.uploadedBlobs.map((b) => b.sha256);
    expect(uploadedShas).toContain(sha256Hex(newImageBytes));
    expect(uploadedShas).not.toContain(sha256Hex(cachedImageBytes));
    expect(server.commitCalls[0]?.requiredRefs).toEqual(["art/cached-logo.png", "art/diagram-01.png"]);
    expect(server.commitCalls[0]?.jobId).toBe("job_42");

    // Lock updated to revision 1
    const lock = await readLock(dir);
    expect(lock?.baseRevision).toBe(1);
    expect(Object.keys(lock?.files ?? {}).sort()).toEqual([
      "art/cached-logo.png",
      "art/diagram-01.png",
      "manuscript/ch01.md",
    ]);

    // 6. status --check-clean now exits 0!
    const cleanAfterPush = await execCli(["status", "--check-clean", "--json"], { cwd: dir, fetch: server.fetch });
    expect(cleanAfterPush.code).toBe(0);
    expect(JSON.parse(cleanAfterPush.stdout)).toMatchObject({
      ok: true,
      clean: true,
      baseRevision: 1,
      missingRefs: [],
    });
  });

  it("detects revision conflict when server is at revision 2 while local baseRevision is 1", async () => {
    const dir = await makeTempDir();
    const server = createMockAldusServer({
      initialFiles: {
        "manuscript/ch01.md": { content: "# Ch 1 v0\n", contentType: "text/markdown" },
      },
    });
    server.serverAdvance({ "manuscript/ch01.md": { content: "# Ch 1 v1\n", contentType: "text/markdown" } });

    expect((await execCli(["init", server.bookId, "--api", server.apiUrl], { cwd: dir, fetch: server.fetch })).code).toBe(0);
    expect((await readLock(dir))?.baseRevision).toBe(1);

    // Another collaborator commits revision 2 on the server
    server.serverAdvance({ "manuscript/ch02.md": { content: "# Ch 2\n", contentType: "text/markdown" } });
    expect(server.book.revision).toBe(2);

    // Local edits chapter 1 and attempts to push on top of stale baseRevision 1
    await writeFile(path.join(dir, "manuscript", "ch01.md"), "# Ch 1 local edit\n", "utf8");
    const pushRes = await execCli(["push", "-m", "Conflicting edit"], { cwd: dir, fetch: server.fetch });
    expect(pushRes.code).toBe(1);
    expect(pushRes.stderr).toContain("newer version (2)");
    expect(pushRes.stderr).toContain("aldus pull");

    // Lock remains unchanged at baseRevision 1
    expect((await readLock(dir))?.baseRevision).toBe(1);
  });

  it("strictly ignores derived outputs (build/, proofs/, release/, design/interior-pages.zip, etc.) in scanWorkspace and status --check-clean", async () => {
    const dir = await makeTempDir();
    const server = createMockAldusServer({
      initialFiles: {
        "manuscript/ch01.md": { content: "# Clean Chapter\n", contentType: "text/markdown" },
      },
    });

    expect((await execCli(["init", server.bookId, "--api", server.apiUrl], { cwd: dir, fetch: server.fetch })).code).toBe(0);

    // Create every canonical ignored derived file & folder
    await mkdir(path.join(dir, "build", "preview"), { recursive: true });
    await mkdir(path.join(dir, "proofs"), { recursive: true });
    await mkdir(path.join(dir, "release"), { recursive: true });
    await mkdir(path.join(dir, "design"), { recursive: true });
    await mkdir(path.join(dir, ".git"), { recursive: true });
    await mkdir(path.join(dir, "node_modules", "pkg"), { recursive: true });

    await writeFile(path.join(dir, "build", "preview", "page-001.png"), "png");
    await writeFile(path.join(dir, "proofs", "interior-proof.pdf"), "pdf");
    await writeFile(path.join(dir, "release", "book.epub"), "epub");
    await writeFile(path.join(dir, "design", "interior-pages.zip"), "zip");
    await writeFile(path.join(dir, "design", "book.matenadar.json"), "{}");
    await writeFile(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
    await writeFile(path.join(dir, "node_modules", "pkg", "index.js"), "");
    await writeFile(path.join(dir, ".DS_Store"), "mac");
    await writeFile(path.join(dir, "manuscript", "Thumbs.db"), "win");

    expect(isIgnoredPath("build/preview/page-001.png")).toBe(true);
    expect(isIgnoredPath("proofs/interior-proof.pdf")).toBe(true);
    expect(isIgnoredPath("release/book.epub")).toBe(true);
    expect(isIgnoredPath("design/interior-pages.zip")).toBe(true);
    expect(isIgnoredPath("design/book.matenadar.json")).toBe(true);
    expect(isIgnoredPath(".aldus/lock.json")).toBe(true);
    expect(isIgnoredPath("manuscript/ch01.md")).toBe(false);

    const scan = await scanWorkspace(dir);
    expect(Object.keys(scan.tracked)).toEqual(["manuscript/ch01.md"]);
    expect(scan.dirty).toBe(false);

    const checkClean = await execCli(["status", "--check-clean"], { cwd: dir, fetch: server.fetch });
    expect(checkClean.code).toBe(0);
  });

  it("pull verifies SHA-256 of downloaded blobs and refuses to overwrite dirty local files without --force", async () => {
    const dir = await makeTempDir();
    const server = createMockAldusServer({
      initialFiles: {
        "manuscript/ch01.md": { content: "# V0\n", contentType: "text/markdown" },
        "manuscript/old.md": { content: "Remove me later\n", contentType: "text/markdown" },
      },
    });

    expect((await execCli(["init", server.bookId, "--api", server.apiUrl], { cwd: dir, fetch: server.fetch })).code).toBe(0);

    // Server advances to revision 1 (updates ch01.md, deletes old.md, adds ch02.md)
    server.serverAdvance({
      "manuscript/ch01.md": { content: "# V1 from server\n", contentType: "text/markdown" },
      "manuscript/old.md": null,
      "manuscript/ch02.md": { content: "# Chapter 2\n", contentType: "text/markdown" },
    });

    // Local modifies ch01.md (dirty!)
    await writeFile(path.join(dir, "manuscript", "ch01.md"), "# Local dirty edit\n", "utf8");

    // 1. pull without --force MUST refuse and leave local edit intact
    const refusedPull = await execCli(["pull"], { cwd: dir, fetch: server.fetch });
    expect(refusedPull.code).toBe(1);
    expect(refusedPull.stderr).toContain("manuscript/ch01.md");
    expect(refusedPull.stderr).toContain("--force");
    expect(await readFile(path.join(dir, "manuscript", "ch01.md"), "utf8")).toBe("# Local dirty edit\n");
    expect((await readLock(dir))?.baseRevision).toBe(0);

    // 2. pull --force with corrupted blob MUST fail SHA-256 verification and NOT overwrite local files
    server.setCorruptDownloadPath("manuscript/ch02.md");
    const corruptPull = await execCli(["pull", "--force"], { cwd: dir, fetch: server.fetch });
    expect(corruptPull.code).toBe(1);
    expect(corruptPull.stderr).toMatch(/SHA-256 mismatch/i);
    expect(await readFile(path.join(dir, "manuscript", "ch01.md"), "utf8")).toBe("# Local dirty edit\n");
    expect((await readLock(dir))?.baseRevision).toBe(0);

    // 3. pull --force with valid blobs succeeds, overwrites dirty file, removes deleted file, updates lock
    server.setCorruptDownloadPath(null);
    const forcedPull = await execCli(["pull", "--force", "--json"], { cwd: dir, fetch: server.fetch });
    expect(forcedPull.code).toBe(0);
    expect(JSON.parse(forcedPull.stdout)).toMatchObject({
      ok: true,
      revision: 1,
      removed: ["manuscript/old.md"],
    });
    expect(await readFile(path.join(dir, "manuscript", "ch01.md"), "utf8")).toBe("# V1 from server\n");
    expect(await readFile(path.join(dir, "manuscript", "ch02.md"), "utf8")).toBe("# Chapter 2\n");
    expect(existsSync(path.join(dir, "manuscript", "old.md"))).toBe(false);
    expect((await readLock(dir))?.baseRevision).toBe(1);
  });

  it("files make warns about unsent edits, starts a build and follows it until the files are ready", async () => {
    const dir = await makeTempDir();
    const server = createMockAldusServer({
      initialFiles: {
        "manuscript/ch01.md": { content: "# Chapter 1\n", contentType: "text/markdown" },
      },
      buildStates: ["queued", "working", "working", "done"],
    });

    expect((await execCli(["init", server.bookId, "--api", server.apiUrl], { cwd: dir, fetch: server.fetch })).code).toBe(0);

    // Warn, don't block: a dirty copy still gets the last sent version's files, with a warning.
    await writeFile(path.join(dir, "manuscript", "ch01.md"), "# Chapter 1 edited\n", "utf8");
    const dirtyBuild = await execCli(["files", "make", "--format", "print"], { cwd: dir, fetch: server.fetch });
    expect(dirtyBuild.code).toBe(0);
    expect(dirtyBuild.stderr).toContain("aren't in Aldus yet");
    expect(dirtyBuild.stderr).toContain("aldus push");
    expect(server.cloudBuilds).toEqual([{ bookId: server.bookId, kind: "print", revision: 0 }]);

    // Push first, then files make builds revision 1 and polls until done.
    expect((await execCli(["push", "-m", "Ready for print"], { cwd: dir, fetch: server.fetch })).code).toBe(0);
    const buildRes = await execCli(["files", "make", "--json"], { cwd: dir, fetch: server.fetch });
    expect(buildRes.code).toBe(0);
    const built = JSON.parse(buildRes.stdout);
    expect(built).toMatchObject({
      ok: true,
      state: "done",
      kind: "all",
      revision: 1,
      buildId: "bld_all_rev1",
      warnings: ["The cover's spine text is close to the fold."],
      bookUrl: `${server.apiUrl}/books/${server.bookId}/publish`,
    });
    expect(built.files).toHaveLength(2);
    expect(server.buildPolls.get("bld_all_rev1")).toBe(4);

    const human = await execCli(["files", "make", "--format", "ebook"], { cwd: dir, fetch: server.fetch });
    expect(human.code).toBe(0);
    expect(human.stdout).toContain("Print interior (212 pages, 4.1 MB):");
    expect(human.stdout).toContain(`See them in Aldus: ${server.apiUrl}/books/${server.bookId}/publish`);

    const bad = await execCli(["files", "make", "--format", "epubcheck", "--json"], { cwd: dir, fetch: server.fetch });
    expect(bad.code).toBe(1);
  });

  it("files make reports a failed build and --no-wait returns at once", async () => {
    const dir = await makeTempDir();
    const server = createMockAldusServer({
      initialFiles: { "manuscript/ch01.md": { content: "# One\n", contentType: "text/markdown" } },
      buildStates: ["working", "failed"],
    });
    expect((await execCli(["init", server.bookId, "--api", server.apiUrl], { cwd: dir, fetch: server.fetch })).code).toBe(0);

    const failed = await execCli(["files", "make", "--json"], { cwd: dir, fetch: server.fetch });
    expect(failed.code).toBe(1);
    expect(JSON.parse(failed.stdout)).toMatchObject({ ok: false, state: "failed", message: expect.stringContaining("no pages yet") });

    const noWait = await execCli(["files", "make", "--no-wait", "--json"], { cwd: dir, fetch: server.fetch });
    expect(noWait.code).toBe(0);
    expect(JSON.parse(noWait.stdout)).toMatchObject({ ok: true, state: "queued", buildId: "bld_all_rev0" });
  });

  it("init writes AGENTS.md and CLAUDE.md with the working rules, never pushes them, and uses the server's links", async () => {
    const dir = await makeTempDir();
    const server = createMockAldusServer({
      initialFiles: {
        "manuscript/ch01.md": { content: "# One\n", contentType: "text/markdown" },
        // A stray copy on the server is never brought down over the local rules.
        "AGENTS.md": { content: "# old rules\n", contentType: "text/markdown" },
      },
      checkpointExtras: {
        links: {
          book: "https://askaldus.com/books/book_test_01",
          pages: "https://askaldus.com/books/book_test_01/pages",
        },
      },
    });

    const init = await execCli(["init", server.bookId, "--api", server.apiUrl, "--json"], { cwd: dir, fetch: server.fetch });
    expect(init.code).toBe(0);
    const initJson = JSON.parse(init.stdout);
    expect(initJson.agentFiles).toEqual(["AGENTS.md", "CLAUDE.md"]);
    expect(initJson.links).toMatchObject({
      book: "https://askaldus.com/books/book_test_01",
      pages: "https://askaldus.com/books/book_test_01/pages",
      write: `${server.apiUrl}/books/book_test_01/write`,
      publish: `${server.apiUrl}/books/book_test_01/publish`,
    });

    const agents = await readFile(path.join(dir, "AGENTS.md"), "utf8");
    expect(agents).toContain(NO_LEAK_RULE);
    expect(agents).toContain("aldus pages build");
    expect(agents).toContain("aldus look");
    expect(agents).toContain("aldus push");
    expect(agents).toContain("aldus status --check-clean");
    expect(agents).toContain("half-sent");
    expect(agents).toContain("https://askaldus.com/books/book_test_01/pages");
    expect(await readFile(path.join(dir, "CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n");

    expect(isIgnoredPath("AGENTS.md")).toBe(true);
    expect(isIgnoredPath("CLAUDE.md")).toBe(true);
    expect(isIgnoredPath("manuscript/AGENTS.md")).toBe(false);
    expect(Object.keys((await readLock(dir))!.files)).toEqual(["manuscript/ch01.md"]);

    const status = await execCli(["status", "--check-clean", "--json"], { cwd: dir, fetch: server.fetch });
    expect(status.code).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({ clean: true, added: [] });

    const push = await execCli(["push", "--json"], { cwd: dir, fetch: server.fetch });
    expect(JSON.parse(push.stdout)).toMatchObject({ ok: true, noop: true });
    expect(server.commitCalls).toHaveLength(0);
  });

  it("extractRequiredRefs scans Markdown links, HTML imgs, and interior/book/cover JSON while ignoring remote URLs and font names", async () => {
    const dir = await makeTempDir();
    await mkdir(path.join(dir, "manuscript"), { recursive: true });
    await mkdir(path.join(dir, "design"), { recursive: true });

    await writeFile(
      path.join(dir, "manuscript", "ch01.md"),
      [
        "# Chapter 1",
        "![Diagram](../art/diagram-01.png)",
        "![External](https://example.com/ignore.png)",
        '<img src="art/inline-photo.jpg" alt="photo" />',
        '<img src="data:image/png;base64,AAAA" />',
        "```md",
        "![InCodeBlock](art/not-real.png)",
        "```",
      ].join("\n"),
      "utf8",
    );

    await writeFile(
      path.join(dir, "design", "interior.json"),
      JSON.stringify({
        matenadar: "1",
        design: { fonts: { text: ["Courier Prime"], display: "Cormorant Garamond" } },
        content: [{ type: "page", elements: [{ type: "image", src: "art/plate-01.png" }] }],
      }),
      "utf8",
    );

    await writeFile(
      path.join(dir, "cover.json"),
      JSON.stringify({
        frontCover: "art/cover-front.png",
        fontFile: "fonts/Custom.ttf",
      }),
      "utf8",
    );

    const refs = await extractRequiredRefs(dir);
    expect(refs).toEqual([
      "art/cover-front.png",
      "art/diagram-01.png",
      "art/inline-photo.jpg",
      "art/plate-01.png",
      "fonts/Custom.ttf",
    ]);
  });

  it("supports streaming multipart blob uploads (PARTS protocol) and credentials persistence", async () => {
    const home = await makeTempDir("aldus-home-");
    const env = { ALDUS_HOME: home };

    await saveCredentials({ apiUrl: "https://api.aldus.ink/", token: "secret_tok", expiresAt: "2099-01-01T00:00:00Z" }, { env });
    const loaded = await loadCredentials({ env });
    expect(loaded).toEqual({
      apiUrl: "https://api.aldus.ink",
      token: "secret_tok",
      expiresAt: "2099-01-01T00:00:00Z",
    });

    const fromFile = await resolveAuth({ env, now: new Date("2026-11-26T00:00:00Z") });
    expect(fromFile).toMatchObject({ token: "secret_tok", source: "file", expired: false });

    const fromEnv = await resolveAuth({ env: { ...env, ALDUS_TOKEN: "env_override_tok" } });
    expect(fromEnv).toMatchObject({ token: "env_override_tok", source: "env" });

    await clearCredentials({ env });
    expect(await loadCredentials({ env })).toBeNull();

    // Multipart PARTS protocol test with small partBytes
    const receivedParts = new Map<number, Uint8Array>();
    let completedParts: { partNumber: number; etag: string }[] = [];
    const multipartFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = (init?.method ?? "GET").toUpperCase();
      const uploadId = url.searchParams.get("u");
      const partNumber = url.searchParams.get("p");

      if (method === "POST" && !uploadId) {
        return Response.json({ uploadId: "mp_123" });
      }
      if (method === "PUT" && uploadId === "mp_123" && partNumber) {
        const bytes = new Uint8Array(await new Response(init?.body ?? null).arrayBuffer());
        receivedParts.set(Number(partNumber), bytes);
        return Response.json({ etag: `etag-${partNumber}` });
      }
      if (method === "POST" && uploadId === "mp_123") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { parts: { partNumber: number; etag: string }[] };
        completedParts = body.parts;
        return new Response(null, { status: 204 });
      }
      return new Response("unexpected", { status: 400 });
    };

    const client = new AldusApiClient({ apiUrl: "https://mock.aldus.ink", fetch: multipartFetch });
    const payload = new Uint8Array(25);
    for (let i = 0; i < payload.length; i += 1) payload[i] = i + 1;

    const storageId = await client.uploadBlob(
      { method: "PARTS", url: "https://files.aldus.ink/upload?sig=abc", storageId: "r2:big", partBytes: 10 },
      payload,
      "application/octet-stream",
    );
    expect(storageId).toBe("r2:big");
    expect(completedParts).toEqual([
      { partNumber: 1, etag: "etag-1" },
      { partNumber: 2, etag: "etag-2" },
      { partNumber: 3, etag: "etag-3" },
    ]);
    expect(receivedParts.get(1)?.byteLength).toBe(10);
    expect(receivedParts.get(2)?.byteLength).toBe(10);
    expect(receivedParts.get(3)?.byteLength).toBe(5);
  });

  // The engine and two open fonts, where this computer has them: `ALDUS_TEST_WASM` / `ALDUS_TEST_FONT_DIR`, the tool's own
  // cache, or a platform checkout beside this one. (Until 7 Dec this looked for them where the tool lived inside the
  // platform's repository, and quietly did nothing.)
  const REAL_WASM = [
    process.env.ALDUS_TEST_WASM ?? "",
    path.join(os.homedir(), ".aldus", "cache", "wasm", MATENADAR_WASM_SHORT_REV, "matenadar.wasm"),
    path.join(PKG_ROOT, "..", "platform", "public", "matenadar", MATENADAR_WASM_SHORT_REV, "matenadar.wasm"),
  ].find((candidate) => candidate && existsSync(candidate));
  const REAL_FONTS = [process.env.ALDUS_TEST_FONT_DIR ?? "", path.join(PKG_ROOT, "..", "platform", "public", "social", "fonts")].find(
    (dir) => dir && existsSync(path.join(dir, "CourierPrime-Regular.ttf")) && existsSync(path.join(dir, "Caveat-VF.ttf")),
  );

  it.skipIf(!REAL_WASM || !REAL_FONTS)("renders real local pages with the folder's own fonts, for this book only, and keeps the previews", async () => {
    const realWasm = REAL_WASM!;
    const fontA = path.join(REAL_FONTS!, "CourierPrime-Regular.ttf");
    // Two families Aldus's type library hasn't got: the folder's own files set them.
    const fontB = path.join(REAL_FONTS!, "Caveat-VF.ttf");

    const dir = await makeTempDir("aldus-wasm-book-");
    const home = await makeTempDir("aldus-wasm-home-");
    const env = { ...process.env, ALDUS_HOME: home, ALDUS_MATENADAR_WASM: realWasm };

    await mkdir(path.join(dir, "design"), { recursive: true });
    await mkdir(path.join(dir, "fonts"), { recursive: true });
    await copyFile(fontA, path.join(dir, "fonts", "CourierPrime-Regular.ttf"));
    await copyFile(fontB, path.join(dir, "fonts", "Caveat-VF.ttf"));

    const doc = {
      matenadar: "1",
      meta: { title: "Local First Smoke Test", author: "Aldus CLI", lang: "en-US" },
      design: {
        colors: { ink: "#1d1b19" },
        fonts: { text: ["Courier Prime"], display: "Caveat" },
        base: { font: "text", size: 10.5, line_height: 1.4, color: "ink" },
        styles: {
          body: { align: "justify", indent: "1.2em", hyphenate: true },
          h1: { font: "display", size: 22, space_after: "1em", align: "center", keep_with_next: true },
        },
        masters: {
          body: {
            width: "6in",
            height: "9in",
            bleed: "0.125in",
            margins: { top: "0.8in", bottom: "0.9in", inside: "0.8in", outside: "0.7in" },
            style: "body",
          },
        },
      },
      content: [
        {
          type: "section",
          id: "ch1",
          master: "body",
          title: "Chapter One",
          flow: [
            { type: "h", id: "h1", level: 1, text: "Chapter One" },
            {
              type: "p",
              id: "p1",
              text: "The local Matenadar engine lays out pages deterministically at zero server cost. ".repeat(12),
            },
          ],
        },
      ],
    };
    await writeFile(path.join(dir, "design", "interior.json"), JSON.stringify(doc, null, 2), "utf8");

    // The fonts are in the folder: nothing is asked of the internet.
    const offline: typeof fetch = async () => {
      throw new TypeError("fetch failed");
    };

    // Direct API test
    const built = await buildLocalPages(dir, { dpi: 96, format: "both", env, fetch: offline });
    expect(built.pageCount).toBeGreaterThanOrEqual(1);
    expect(built.fingerprints).toHaveLength(built.pageCount);
    expect(built.fingerprints[0]).toBeTruthy();
    expect(built.missingFiles).toEqual([]);
    expect(built.facesUsed.map((f) => f.family)).toEqual(
      expect.arrayContaining(["Courier Prime", "Caveat"]),
    );

    const png1 = await readFile(path.join(dir, "build", "preview", "page-001.png"));
    expect([...png1.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]); // PNG magic header

    const svg1 = await readFile(path.join(dir, "build", "preview", "page-001.svg"), "utf8");
    expect(svg1).toContain("<svg");

    // The folder's fonts set this book's pages, and only this book's: none is kept where another book's build would read it.
    const cachedShaA = sha256Hex(new Uint8Array(await readFile(fontA)));
    expect(existsSync(path.join(fontCacheDir(env), cachedShaA))).toBe(false);
    expect(built.fontSources).toEqual([
      { family: "Caveat", from: "folder", files: ["fonts/Caveat-VF.ttf"] },
      { family: "Courier Prime", from: "folder", files: ["fonts/CourierPrime-Regular.ttf"] },
    ]);

    // Verify `aldus pages build` and `aldus look 1` CLI commands
    const cliBuild = await execCli(["pages", "build", "--dpi", "72", "--json"], { cwd: dir, env, fetch: offline });
    expect(cliBuild.code).toBe(0);
    const cliBuildJson = JSON.parse(cliBuild.stdout);
    expect(cliBuildJson.pageCount).toBe(built.pageCount);
    expect(cliBuildJson.fingerprints).toEqual(built.fingerprints);

    const look1 = await execCli(["look", "1", "--json"], { cwd: dir, env });
    expect(look1.code).toBe(0);
    expect(JSON.parse(look1.stdout)).toMatchObject({
      ok: true,
      page: 1,
      fingerprint: built.fingerprints[0],
      pngPath: path.join(dir, "build", "preview", "page-001.png"),
    });

    // Verify `build/preview/` outputs are strictly ignored by workspace sync
    const scan = await scanWorkspace(dir, null);
    expect(Object.keys(scan.tracked).some((p) => p.startsWith("build/"))).toBe(false);
  });


  it("runs version and --help cleanly including via bin/aldus.mjs", async () => {
    const pkg = JSON.parse(await readFile(path.join(PKG_ROOT, "package.json"), "utf8")) as Record<string, unknown>;
    expect(pkg.name).toBe("@askaldus/cli");
    expect(PACKAGE_NAME).toBe(pkg.name);
    expect(CLI_VERSION).toBe(pkg.version);
    expect(pkg.bin).toEqual({ aldus: "bin/aldus.mjs" });
    expect(pkg.publishConfig).toEqual({ access: "public" });
    expect(pkg.files).toEqual(["bin", "dist"]);
    expect(pkg.dependencies ?? {}).toEqual({});
    // The two native packages the runner's server program loads: the platform's own versions, and optional.
    expect(pkg.optionalDependencies).toEqual({ "@resvg/resvg-js": "^2.6.2", sharp: "0.34.5" });

    const dir = await makeTempDir();
    const ver = await execCli(["version", "--json"], { cwd: dir });
    expect(ver.code).toBe(0);
    expect(JSON.parse(ver.stdout)).toMatchObject({ name: "@askaldus/cli", version: CLI_VERSION });

    const help = await execCli(["--help"], { cwd: dir });
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("aldus push");
    expect(help.stdout).toContain("aldus pages build");
    expect(help.stdout).toContain("aldus files make");
    expect(help.stdout).toContain("aldus runner");
    expect(help.stdout).toContain("aldus runner --status | --stop");

    const helpJson = await execCli(["--help", "--json"], { cwd: dir });
    expect(JSON.parse(helpJson.stdout)).toMatchObject({ ok: true, name: "@askaldus/cli" });

    // Smoke-test bin/aldus.mjs directly under Node
    const binPath = path.join(PKG_ROOT, "bin", "aldus.mjs");
    expect(existsSync(binPath)).toBe(true);
    const { stdout } = await execFileAsync(process.execPath, [binPath, "version", "--json"], { cwd: dir });
    expect(JSON.parse(stdout)).toMatchObject({ name: "@askaldus/cli", version: CLI_VERSION });
  });
});

describe("@askaldus/cli and the runner's files", () => {
  it("init, pull and push keep the book's settings and place its files where the runner looks first", async () => {
    const home = await makeTempDir("aldus-home-");
    const dir = await makeTempDir("aldus-book-");
    const env = { ALDUS_TOKEN: "tok_test_123", ALDUS_HOME: home };
    const settings = JSON.stringify({ bookId: "book_test_01", title: "Happy Cats", settings: { "setting:trim": { value: "8.5x11", hash: "h", version: 1 } } });
    const server = createMockAldusServer({
      initialFiles: {
        "manuscript/chapter-01.md": { content: "# One\n\nA cat.", contentType: "text/markdown" },
        "visuals/cat.png": { content: new Uint8Array([137, 80, 78, 71, 1, 2, 3]), contentType: "image/png" },
        ".aldus/settings.json": { content: settings, contentType: "application/json" },
      },
    });
    const kept = (bytes: Uint8Array | string) =>
      path.join(runnerFilesDir(env), "ws_test_01", sha256Hex(typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes));

    const init = await execCli(["init", server.bookId, "--json"], { cwd: dir, fetch: server.fetch, env });
    expect(init.code).toBe(0);
    expect(JSON.parse(init.stdout).fileCount).toBe(2);

    // The settings are local notes beside the lock: read by `aldus pages build`, never tracked or sent.
    expect(await readFile(path.join(dir, ".aldus", "settings.json"), "utf8")).toBe(settings);
    expect(Object.keys((await readLock(dir))!.files).sort()).toEqual(["manuscript/chapter-01.md", "visuals/cat.png"]);
    expect(await readFile(kept("# One\n\nA cat."), "utf8")).toBe("# One\n\nA cat.");
    expect(existsSync(kept(new Uint8Array([137, 80, 78, 71, 1, 2, 3])))).toBe(true);

    // A push places what it sent.
    await mkdir(path.join(dir, "visuals"), { recursive: true });
    await writeFile(path.join(dir, "visuals", "dog.png"), "a dog, drawn");
    const push = await execCli(["push", "--json"], { cwd: dir, fetch: server.fetch, env });
    expect(push.code).toBe(0);
    expect(await readFile(kept("a dog, drawn"), "utf8")).toBe("a dog, drawn");
    expect(server.commitCalls.at(-1)!.put.map((file) => file.path)).toEqual(["visuals/dog.png"]);

    // A pull places what it brought, and brings the settings as they are now.
    const changed = JSON.stringify({ bookId: "book_test_01", title: "Happy Cats", settings: { "setting:trim": { value: "8x10", hash: "i", version: 2 } } });
    server.serverAdvance({
      "visuals/bird.png": { content: "a bird, drawn", contentType: "image/png" },
      ".aldus/settings.json": { content: changed, contentType: "application/json" },
    });
    const pull = await execCli(["pull", "--json"], { cwd: dir, fetch: server.fetch, env });
    expect(pull.code).toBe(0);
    expect(JSON.parse(pull.stdout).downloaded).toEqual(["visuals/bird.png"]);
    expect(await readFile(kept("a bird, drawn"), "utf8")).toBe("a bird, drawn");
    expect(await readFile(path.join(dir, ".aldus", "settings.json"), "utf8")).toBe(changed);

    // Nothing about the cache is a change to the book.
    const status = await execCli(["status", "--check-clean", "--json"], { cwd: dir, fetch: server.fetch, env });
    expect(status.code).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({ clean: true, runner: { running: false } });
    const said = await execCli(["status"], { cwd: dir, fetch: server.fetch, env });
    expect(said.stdout).toContain("No runner is running on this computer");

    // A copy with no workspace id of its own is not placed anywhere.
    const plain = createMockAldusServer({ initialFiles: { "a.md": { content: "a", contentType: "text/markdown" } }, checkpointExtras: { workspaceId: undefined } });
    const other = await makeTempDir("aldus-book-");
    const otherHome = await makeTempDir("aldus-home-");
    expect((await execCli(["init", plain.bookId], { cwd: other, fetch: plain.fetch, env: { ...env, ALDUS_HOME: otherHome } })).code).toBe(0);
    expect(existsSync(runnerFilesDir({ ALDUS_HOME: otherHome }))).toBe(false);
  });

  it("builds with the engine Aldus names after a push, not the one of the last pull (7 Dec)", async () => {
    const home = await makeTempDir("aldus-home-");
    const dir = await makeTempDir("aldus-book-");
    const env = { ALDUS_TOKEN: "tok_test_123", ALDUS_HOME: home };
    const old = { revision: "8e96dcdd2a7cbdf2fdaf474761bc283a8e6aae17", url: "https://mock.aldus.ink/matenadar/8e96dcdd2a7c/" };
    const now = { revision: "2b71ac55732601f032281977df9d41867732bda9", url: "https://mock.aldus.ink/matenadar/2b71ac557326/" };
    const commitExtras: Record<string, unknown> = {};
    const server = createMockAldusServer({
      initialFiles: { "manuscript/chapter-01.md": { content: "# One\n\nA cat.", contentType: "text/markdown" } },
      checkpointExtras: { engine: { matenadar: old } },
      commitExtras,
    });
    expect((await execCli(["init", server.bookId], { cwd: dir, fetch: server.fetch, env })).code).toBe(0);
    const engineHere = async () => (JSON.parse(await readFile(path.join(dir, ".aldus", "book.json"), "utf8")) as { engine: { matenadar: unknown } }).engine.matenadar;
    expect(await engineHere()).toEqual(old);

    // Aldus moves to a new engine; a push (no pull) takes it from the commit's answer.
    commitExtras.engine = { matenadar: now };
    await writeFile(path.join(dir, "manuscript", "chapter-01.md"), "# One\n\nA cat, asleep.");
    expect((await execCli(["push"], { cwd: dir, fetch: server.fetch, env })).code).toBe(0);
    expect(await engineHere()).toEqual(now);

    // A server that names none leaves the copy's engine as it was.
    delete commitExtras.engine;
    await writeFile(path.join(dir, "manuscript", "chapter-01.md"), "# One\n\nA cat, awake.");
    expect((await execCli(["push"], { cwd: dir, fetch: server.fetch, env })).code).toBe(0);
    expect(await engineHere()).toEqual(now);
  });

  it("brings in what Aldus changed meanwhile after a push, instead of asking for a pull (7 Dec)", async () => {
    const home = await makeTempDir("aldus-home-");
    const dir = await makeTempDir("aldus-book-");
    const env = { ALDUS_TOKEN: "tok_test_123", ALDUS_HOME: home };
    const settings = JSON.stringify({ bookId: "book_test_01", settings: { "setting:trim": { value: "8.5x11", hash: "h", version: 1 } } });
    const server = createMockAldusServer({
      initialFiles: {
        "manuscript/chapter-01.md": { content: "# One\n\nA cat.", contentType: "text/markdown" },
        ".aldus/settings.json": { content: settings, contentType: "application/json" },
      },
    });
    expect((await execCli(["init", server.bookId], { cwd: dir, fetch: server.fetch, env })).code).toBe(0);

    // The book's settings change in Aldus (the trim, set through the connector) and its layout makes new pages.
    const changed = JSON.stringify({ bookId: "book_test_01", settings: { "setting:trim": { value: "5x8", hash: "i", version: 2 } } });
    server.serverMovesOn({
      ".aldus/settings.json": { content: changed, contentType: "application/json" },
      "design/interior-pages.json": { content: "{\"pages\":3}", contentType: "application/json" },
    });

    await writeFile(path.join(dir, "manuscript", "chapter-01.md"), "# One\n\nA cat, asleep.");
    const push = await execCli(["push"], { cwd: dir, fetch: server.fetch, env });
    expect(push.code).toBe(0);
    expect(push.stdout).toContain("Sent to Aldus as version 2: 1 file new or changed, 0 removed.");
    expect(push.stdout).toContain("Brought in Aldus's newer copies of 2 files (.aldus/settings.json, design/interior-pages.json).");
    expect(push.stdout).not.toContain("aldus pull");

    // The copy is Aldus's latest, settings and all: nothing to pull, nothing to send.
    expect(await readFile(path.join(dir, ".aldus", "settings.json"), "utf8")).toBe(changed);
    expect(await readFile(path.join(dir, "design", "interior-pages.json"), "utf8")).toBe("{\"pages\":3}");
    const pull = JSON.parse((await execCli(["pull", "--json"], { cwd: dir, fetch: server.fetch, env })).stdout);
    expect(pull).toMatchObject({ ok: true, downloaded: [], removed: [] });
    expect((await execCli(["status", "--check-clean"], { cwd: dir, fetch: server.fetch, env })).code).toBe(0);

    // Where it can't bring them in (the address can't be read now), it still says to pull.
    server.serverMovesOn({ ".aldus/settings.json": { content: settings, contentType: "application/json" } });
    await writeFile(path.join(dir, "manuscript", "chapter-01.md"), "# One\n\nA cat, awake.");
    const failing: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if ((init?.method ?? "GET") === "GET" && url.pathname === `/api/books/${server.bookId}/checkpoint`) return new Response("unavailable", { status: 503 });
      return server.fetch(input, init);
    };
    const again = await execCli(["push"], { cwd: dir, fetch: failing, env });
    expect(again.code).toBe(0);
    expect(again.stdout).toContain("Aldus has newer copies of 1 file (.aldus/settings.json): run `aldus pull` before you go on.");
  });
});

/**
 * A local fake of Aldus's sign-in (Clerk at clerk.askaldus.com): discovery,
 * dynamic client registration, authorization code + PKCE, the device code
 * grant, refresh tokens with rotation, revocation, and `/api/cli/me`.
 */
function createFakeOAuth(options: { devicePendingPolls?: number; registerDeviceGrant?: boolean } = {}) {
  const apiUrl = "https://app.aldus.test";
  const issuer = "https://signin.aldus.test";
  const clients = new Map<string, { redirectUris: string[]; grantTypes: string[] }>();
  const codes = new Map<string, { clientId: string; redirectUri: string; challenge: string; scope: string }>();
  const access = new Map<string, { clientId: string }>();
  const refresh = new Map<string, { clientId: string }>();
  const devices = new Map<string, { clientId: string; polls: number; approved: boolean }>();
  const registrations: Record<string, unknown>[] = [];
  const revoked: { token: string; hint: string | null }[] = [];
  const tokenGrants: string[] = [];
  let counter = 0;
  const next = (prefix: string) => `${prefix}_${++counter}_${"x".repeat(12)}`;

  const issue = (clientId: string) => {
    const accessToken = next("at");
    const refreshToken = next("rt");
    access.set(accessToken, { clientId });
    refresh.set(refreshToken, { clientId });
    return Response.json({ access_token: accessToken, token_type: "Bearer", expires_in: 3600, refresh_token: refreshToken, scope: "openid profile email offline_access" });
  };
  const oauthError = (error: string, status = 400) => Response.json({ error }, { status });
  const formOf = async (init?: RequestInit) => new URLSearchParams(String(init?.body ?? ""));

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const key = `${method} ${url.origin}${url.pathname}`;

    if (key === `GET ${apiUrl}/.well-known/oauth-authorization-server`) {
      return Response.json({
        issuer,
        authorization_endpoint: `${issuer}/oauth/authorize`,
        token_endpoint: `${issuer}/oauth/token`,
        revocation_endpoint: `${issuer}/oauth/token/revoke`,
        device_authorization_endpoint: `${issuer}/oauth/device_authorization`,
        registration_endpoint: `${issuer}/oauth/register`,
        grant_types_supported: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:device_code"],
        code_challenge_methods_supported: ["S256"],
        scopes_supported: ["openid", "profile", "email", "offline_access"],
      });
    }

    if (key === `POST ${issuer}/oauth/register`) {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      registrations.push(body);
      const grantTypes = (body.grant_types as string[]) ?? [];
      if (options.registerDeviceGrant === false && grantTypes.includes("urn:ietf:params:oauth:grant-type:device_code")) {
        return Response.json({ error: "invalid_client_metadata" }, { status: 400 });
      }
      const redirectUris = (body.redirect_uris as string[]) ?? [];
      if (body.token_endpoint_auth_method !== "none" || !redirectUris.every((u) => /^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(u))) {
        return Response.json({ error: "invalid_redirect_uri" }, { status: 400 });
      }
      const clientId = next("client");
      clients.set(clientId, { redirectUris, grantTypes });
      return Response.json({ client_id: clientId, redirect_uris: redirectUris, token_endpoint_auth_method: "none" }, { status: 201 });
    }

    if (key === `POST ${issuer}/oauth/device_authorization`) {
      const form = await formOf(init);
      const clientId = form.get("client_id") ?? "";
      if (!clients.has(clientId)) return oauthError("invalid_client", 401);
      const deviceCode = next("dc");
      devices.set(deviceCode, { clientId, polls: 0, approved: false });
      return Response.json({
        device_code: deviceCode,
        user_code: "WDJB-MJHT",
        verification_uri: `${issuer}/oauth/device`,
        verification_uri_complete: `${issuer}/oauth/device?user_code=WDJB-MJHT`,
        expires_in: 600,
        interval: 5,
      });
    }

    if (key === `POST ${issuer}/oauth/token`) {
      const form = await formOf(init);
      const grant = form.get("grant_type") ?? "";
      tokenGrants.push(grant);
      const clientId = form.get("client_id") ?? "";
      if (!clients.has(clientId)) return oauthError("invalid_client", 401);

      if (grant === "authorization_code") {
        const record = codes.get(form.get("code") ?? "");
        if (!record || record.clientId !== clientId || record.redirectUri !== form.get("redirect_uri")) return oauthError("invalid_grant");
        const verifier = form.get("code_verifier") ?? "";
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        if (challenge !== record.challenge) return oauthError("invalid_grant");
        codes.delete(form.get("code")!);
        return issue(clientId);
      }

      if (grant === "refresh_token") {
        const token = form.get("refresh_token") ?? "";
        const record = refresh.get(token);
        if (!record || record.clientId !== clientId) return oauthError("invalid_grant");
        refresh.delete(token); // rotation
        return issue(clientId);
      }

      if (grant === "urn:ietf:params:oauth:grant-type:device_code") {
        const device = devices.get(form.get("device_code") ?? "");
        if (!device) return oauthError("invalid_grant");
        device.polls += 1;
        if (device.polls <= (options.devicePendingPolls ?? 2)) return oauthError("authorization_pending");
        devices.delete(form.get("device_code")!);
        return issue(device.clientId);
      }
      return oauthError("unsupported_grant_type");
    }

    if (key === `POST ${issuer}/oauth/token/revoke`) {
      const form = await formOf(init);
      const token = form.get("token") ?? "";
      revoked.push({ token, hint: form.get("token_type_hint") });
      access.delete(token);
      refresh.delete(token);
      return new Response(null, { status: 200 });
    }

    if (key === `GET ${apiUrl}/api/cli/me`) {
      const header = new Headers(init?.headers).get("authorization") ?? "";
      const token = header.replace(/^Bearer\s+/i, "");
      if (!access.has(token) && token !== "ci_token_from_env_123") {
        return Response.json({ ok: false, error: "invalid_token", message: "Sign in again." }, { status: 401 });
      }
      return Response.json({
        ok: true,
        user: { id: "user_ada", name: "Ada Lovelace", email: "ada@example.com" },
        workspaceId: "ws_ada",
        isAdmin: false,
      });
    }

    return new Response(`Unhandled fake OAuth route: ${key}`, { status: 404 });
  };

  /** Plays the author's browser: checks the authorize request, approves it, follows the loopback redirect. */
  const browser = async (authorizeUrl: string): Promise<boolean> => {
    const u = new URL(authorizeUrl);
    expect(`${u.origin}${u.pathname}`).toBe(`${issuer}/oauth/authorize`);
    expect(u.searchParams.get("response_type")).toBe("code");
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("scope")).toContain("offline_access");
    const clientId = u.searchParams.get("client_id")!;
    const redirectUri = u.searchParams.get("redirect_uri")!;
    expect(clients.get(clientId)?.redirectUris).toContain(redirectUri);
    const code = next("code");
    codes.set(code, { clientId, redirectUri, challenge: u.searchParams.get("code_challenge")!, scope: u.searchParams.get("scope")! });
    const back = new URL(redirectUri);
    back.searchParams.set("code", code);
    back.searchParams.set("state", u.searchParams.get("state")!);
    back.searchParams.set("iss", issuer);
    const page = await globalThis.fetch(back);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("You're signed in to Aldus");
    return true;
  };

  return { apiUrl, issuer, fetch: fetchImpl, browser, clients, access, refresh, registrations, revoked, tokenGrants };
}

describe("@askaldus/cli sign-in", () => {
  const NOW = new Date("2026-11-26T12:00:00.000Z");
  const at = (ms: number) => () => new Date(NOW.getTime() + ms);

  it("uses Aldus's own CLI client at Aldus's sign-in: no registration, any loopback port, sign-in with a code", async () => {
    const home = await makeTempDir("aldus-known-client-");
    const issuer = "https://clerk.askaldus.com";
    const redirectUri = "http://127.0.0.1:61200/callback";
    let registered = 0;
    const fetchImpl = (async () => {
      registered += 1;
      return new Response("{}", { status: 500 });
    }) as unknown as typeof fetch;

    const client = await ensureClient(
      { issuer, authorization_endpoint: `${issuer}/oauth/authorize`, token_endpoint: `${issuer}/oauth/token`, registration_endpoint: `${issuer}/oauth/register` },
      redirectUri,
      { env: { ALDUS_HOME: home }, fetch: fetchImpl },
    );

    expect(client).toMatchObject({ issuer, clientId: KNOWN_CLIENTS[issuer], redirectUri });
    expect(registered).toBe(0);
    expect(existsSync(path.join(home, "client.json"))).toBe(false);
    expect(knownClient(`${issuer}/`, redirectUri)?.clientId).toBe(KNOWN_CLIENTS[issuer]);
    // Any other sign-in still registers a client of its own.
    expect(knownClient("http://127.0.0.1:4010", redirectUri)).toBeNull();
  });

  it("signs in through the browser with PKCE on a loopback listener, registering the client once", async () => {
    const dir = await makeTempDir();
    const home = await makeTempDir("aldus-oauth-home-");
    const oauth = createFakeOAuth();
    const env = { ALDUS_HOME: home, ALDUS_API_URL: oauth.apiUrl };

    const first = await execCli(["login", "--json"], { cwd: dir, env, fetch: oauth.fetch, openBrowser: oauth.browser, canOpenBrowser: true, now: at(0) });
    expect(first.code).toBe(0);
    expect(JSON.parse(first.stdout)).toMatchObject({
      ok: true,
      method: "browser",
      apiUrl: oauth.apiUrl,
      user: { name: "Ada Lovelace", email: "ada@example.com" },
    });
    expect(first.stderr).toContain("Opened your browser to sign in to Aldus");
    expect(oauth.registrations).toHaveLength(1);
    expect(oauth.registrations[0]).toMatchObject({
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:device_code"],
    });

    const creds = await loadCredentials({ env });
    expect(creds).toMatchObject({
      apiUrl: oauth.apiUrl,
      issuer: oauth.issuer,
      tokenEndpoint: `${oauth.issuer}/oauth/token`,
      revocationEndpoint: `${oauth.issuer}/oauth/token/revoke`,
      expiresAt: new Date(NOW.getTime() + 3600_000).toISOString(),
    });
    expect(creds?.refreshToken).toMatch(/^rt_/);
    expect(oauth.access.has(creds!.token)).toBe(true);
    if (process.platform !== "win32") {
      const { stat } = await import("node:fs/promises");
      expect((await stat(path.join(home, "credentials.json"))).mode & 0o777).toBe(0o600);
      expect((await stat(path.join(home, "client.json"))).mode & 0o777).toBe(0o600);
    }

    const human = await execCli(["whoami"], { cwd: dir, env, fetch: oauth.fetch, now: at(0) });
    expect(human.code).toBe(0);
    expect(human.stdout).toContain("Signed in to Aldus as Ada Lovelace (ada@example.com).");

    // A second sign-in reuses the registered client (and its loopback port when free).
    const second = await execCli(["login", "--json"], { cwd: dir, env, fetch: oauth.fetch, openBrowser: oauth.browser, canOpenBrowser: true, now: at(0) });
    expect(second.code).toBe(0);
    expect(oauth.registrations).toHaveLength(1);
  });

  it("uses the device code when asked or when no browser can open, and prints the link and code", async () => {
    const dir = await makeTempDir();
    const home = await makeTempDir("aldus-device-home-");
    const oauth = createFakeOAuth({ devicePendingPolls: 2 });
    const env = { ALDUS_HOME: home, ALDUS_API_URL: oauth.apiUrl };

    const device = await execCli(["login", "--device", "--json"], { cwd: dir, env, fetch: oauth.fetch, now: at(0) });
    expect(device.code).toBe(0);
    expect(JSON.parse(device.stdout)).toMatchObject({ ok: true, method: "device", user: { name: "Ada Lovelace" } });
    expect(device.stderr).toContain(`${oauth.issuer}/oauth/device?user_code=WDJB-MJHT`);
    expect(device.stderr).toContain("WDJB-MJHT");
    expect(oauth.tokenGrants.filter((g) => g.endsWith("device_code"))).toHaveLength(3);

    const headless = await execCli(["login", "--json"], { cwd: dir, env, fetch: oauth.fetch, canOpenBrowser: false, now: at(0) });
    expect(JSON.parse(headless.stdout)).toMatchObject({ ok: true, method: "device" });
    expect(oauth.registrations).toHaveLength(1);

    // A browser that fails to open falls back to the code too.
    const failing = await execCli(["login", "--json"], { cwd: dir, env, fetch: oauth.fetch, canOpenBrowser: true, openBrowser: async () => false, now: at(0) });
    expect(JSON.parse(failing.stdout)).toMatchObject({ ok: true, method: "device" });
  });

  it("registers without the device grant when the sign-in won't take it", async () => {
    const dir = await makeTempDir();
    const home = await makeTempDir("aldus-nodevice-home-");
    const oauth = createFakeOAuth({ registerDeviceGrant: false });
    const env = { ALDUS_HOME: home, ALDUS_API_URL: oauth.apiUrl };
    const res = await execCli(["login", "--json"], { cwd: dir, env, fetch: oauth.fetch, openBrowser: oauth.browser, canOpenBrowser: true, now: at(0) });
    expect(res.code).toBe(0);
    expect(oauth.registrations.map((r) => r.grant_types)).toEqual([
      ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:device_code"],
      ["authorization_code", "refresh_token"],
    ]);
  });

  it("refreshes before expiry and on a 401, keeping the rotated refresh token", async () => {
    const dir = await makeTempDir();
    const home = await makeTempDir("aldus-refresh-home-");
    const oauth = createFakeOAuth();
    const env = { ALDUS_HOME: home, ALDUS_API_URL: oauth.apiUrl };
    expect((await execCli(["login"], { cwd: dir, env, fetch: oauth.fetch, openBrowser: oauth.browser, canOpenBrowser: true, now: at(0) })).code).toBe(0);
    const original = (await loadCredentials({ env }))!;

    // 1. Within a minute of the end: refreshed before the call.
    const nearEnd = await execCli(["whoami", "--json"], { cwd: dir, env, fetch: oauth.fetch, now: at(3600_000 - 30_000) });
    expect(nearEnd.code).toBe(0);
    const afterExpiry = (await loadCredentials({ env }))!;
    expect(afterExpiry.token).not.toBe(original.token);
    expect(afterExpiry.refreshToken).not.toBe(original.refreshToken);
    expect(oauth.refresh.has(original.refreshToken!)).toBe(false);
    expect(afterExpiry.expiresAt).toBe(new Date(NOW.getTime() + 3600_000 - 30_000 + 3600_000).toISOString());

    // 2. The sign-in ended early (a 401): refreshed once and the call tried again.
    oauth.access.delete(afterExpiry.token);
    const onUnauthorized = await execCli(["whoami", "--json"], { cwd: dir, env, fetch: oauth.fetch, now: at(3600_000) });
    expect(onUnauthorized.code).toBe(0);
    expect(JSON.parse(onUnauthorized.stdout)).toMatchObject({ authenticated: true, user: { id: "user_ada" } });
    const afterRetry = (await loadCredentials({ env }))!;
    expect(afterRetry.token).not.toBe(afterExpiry.token);

    // 3. Refresh refused too: whoami says so plainly.
    oauth.access.delete(afterRetry.token);
    oauth.refresh.delete(afterRetry.refreshToken!);
    const ended = await execCli(["whoami"], { cwd: dir, env, fetch: oauth.fetch, now: at(3600_000) });
    expect(ended.code).toBe(1);
    expect(ended.stdout).toContain("Your sign-in to Aldus has ended. Run `aldus login`.");
  });

  it("logout revokes both tokens and deletes them; ALDUS_TOKEN still works for CI", async () => {
    const dir = await makeTempDir();
    const home = await makeTempDir("aldus-logout-home-");
    const oauth = createFakeOAuth();
    const env = { ALDUS_HOME: home, ALDUS_API_URL: oauth.apiUrl };
    expect((await execCli(["login"], { cwd: dir, env, fetch: oauth.fetch, openBrowser: oauth.browser, canOpenBrowser: true, now: at(0) })).code).toBe(0);
    const creds = (await loadCredentials({ env }))!;

    const out = await execCli(["logout", "--json"], { cwd: dir, env, fetch: oauth.fetch, now: at(0) });
    expect(out.code).toBe(0);
    expect(JSON.parse(out.stdout)).toMatchObject({ ok: true, cleared: true, revoked: true });
    expect(oauth.revoked).toEqual(
      expect.arrayContaining([
        { token: creds.refreshToken, hint: "refresh_token" },
        { token: creds.token, hint: "access_token" },
      ]),
    );
    expect(await loadCredentials({ env })).toBeNull();

    const signedOut = await execCli(["whoami", "--json"], { cwd: dir, env, fetch: oauth.fetch, now: at(0) });
    expect(signedOut.code).toBe(1);
    expect(JSON.parse(signedOut.stdout)).toMatchObject({ ok: false, authenticated: false, source: "none" });

    const ci = await execCli(["whoami", "--json"], { cwd: dir, env: { ...env, ALDUS_TOKEN: "ci_token_from_env_123" }, fetch: oauth.fetch, now: at(0) });
    expect(ci.code).toBe(0);
    expect(JSON.parse(ci.stdout)).toMatchObject({ authenticated: true, source: "env", user: { name: "Ada Lovelace" } });

    // A token from elsewhere can still be saved by hand.
    const manual = await execCli(["login", "--token", "tok_test_1234567890", "--json"], { cwd: dir, env, fetch: oauth.fetch, now: at(0) });
    expect(JSON.parse(manual.stdout)).toMatchObject({ ok: true, method: "token" });
    expect((await resolveAuth({ env })).source).toBe("file");
    expect(DEFAULT_API_URL).toBe("https://askaldus.com");
  });
});

describe("@askaldus/cli layout engine", () => {
  it("downloads the engine the server names once, checks its SHA-256 and caches it", async () => {
    const home = await makeTempDir("aldus-engine-home-");
    const cwd = await makeTempDir("aldus-engine-cwd-");
    const env = { ALDUS_HOME: home };
    const bytes = new TextEncoder().encode("\0asm-fake-engine-bytes");
    const sha = sha256Hex(bytes);
    const revision = "abcdef0123456789abcdef0123456789abcdef01";
    let downloads = 0;
    const fetchImpl: typeof fetch = async (input) => {
      downloads += 1;
      expect(String(input)).toBe("https://app.aldus.test/matenadar/abcdef012345/matenadar.wasm");
      return new Response(bytes.slice(), { status: 200 });
    };

    const opts = engineWasmOptions({ revision, url: "/matenadar/abcdef012345/matenadar.wasm", sha256: sha }, "https://app.aldus.test");
    expect(opts).toEqual({ revision, wasmUrl: "https://app.aldus.test/matenadar/abcdef012345/matenadar.wasm", sha256: sha });
    expect(engineWasmOptions(null)).toEqual({});

    const first = await resolveWasmPath({ ...opts, env, cwd, fetch: fetchImpl });
    expect(first).toBe(wasmCachePath(revision, env));
    expect(await readFile(first)).toEqual(Buffer.from(bytes));
    const second = await resolveWasmPath({ ...opts, env, cwd, fetch: fetchImpl });
    expect(second).toBe(first);
    expect(downloads).toBe(1);

    const otherRevision = "0123456789abcdef0123456789abcdef01234567";
    await expect(
      resolveWasmPath({ revision: otherRevision, wasmUrl: "https://app.aldus.test/x.wasm", sha256: "0".repeat(64), env, cwd, fetch: async () => new Response(bytes.slice()) }),
    ).rejects.toThrow(/damaged/);
    expect(existsSync(wasmCachePath(otherRevision, env))).toBe(false);
  });
});

describe("@askaldus/cli without a sign-in, and what it says of itself (30 Nov)", () => {
  it("prints the version for --version and -v, and help for a bare command or --help", async () => {
    const dir = await makeTempDir();
    const env = { ALDUS_HOME: await makeTempDir("aldus-home-") };

    for (const flag of ["--version", "-v", "-V"]) {
      const said = await execCli([flag], { cwd: dir, env });
      expect(said.code, flag).toBe(0);
      expect(said.stdout.trim(), flag).toMatch(new RegExp(`^@askaldus/cli v${CLI_VERSION.replace(/\./g, "\\.")} \\(layout engine `));
      expect(said.stdout, flag).not.toContain("Usage:");
    }
    expect(JSON.parse((await execCli(["--version", "--json"], { cwd: dir, env })).stdout)).toMatchObject({ name: "@askaldus/cli", version: CLI_VERSION });

    for (const argv of [[], ["--help"], ["help"], ["--help", "--version"]]) {
      const help = await execCli(argv, { cwd: dir, env });
      expect(help.code).toBe(0);
      expect(help.stdout).toContain("Usage:");
    }
    expect((await execCli(["--help"], { cwd: dir, env })).stdout).toContain("(also --version, -v)");
  });

  it("init checks the sign-in before it makes anything: no folder is left behind", async () => {
    const cwd = await makeTempDir();
    const env = { ALDUS_HOME: await makeTempDir("aldus-home-") };
    const server = createMockAldusServer({ initialFiles: { "manuscript/ch01.md": { content: "# One\n", contentType: "text/markdown" } } });

    const unsigned = await execCli(["init", server.bookId, "--dir", "my-book/copy", "--api", server.apiUrl], { cwd, env, fetch: server.fetch });
    expect(unsigned.code).toBe(1);
    expect(unsigned.stderr).toContain("You're not signed in to Aldus: run `aldus login` first (it opens the browser and needs the author's click).");
    expect(unsigned.stderr).toContain("On unattended work, work on the book through Aldus's connector instead of a local copy.");
    expect(readdirSync(cwd)).toEqual([]);

    const asJson = await execCli(["init", server.bookId, "--dir", "my-book", "--api", server.apiUrl, "--json"], { cwd, env, fetch: server.fetch });
    expect(JSON.parse(asJson.stdout)).toMatchObject({ ok: false, error: "not_signed_in" });
    expect(readdirSync(cwd)).toEqual([]);

    // A book that isn't there, or a file that arrives damaged, leaves nothing either: both are known before the folder is made.
    const signedIn = { ...env, ALDUS_TOKEN: "tok_test_123" };
    const noBook = await execCli(["init", "book_missing", "--dir", "my-book", "--api", server.apiUrl], { cwd, env: signedIn, fetch: server.fetch });
    expect(noBook.code).toBe(1);
    server.setCorruptDownloadPath("manuscript/ch01.md");
    const damaged = await execCli(["init", server.bookId, "--dir", "my-book", "--api", server.apiUrl], { cwd, env: signedIn, fetch: server.fetch });
    expect(damaged.code).toBe(1);
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("init takes away what it made when it can't finish, and nothing that was there before", async () => {
    const cwd = await makeTempDir();
    const env = { ALDUS_HOME: await makeTempDir("aldus-home-"), ALDUS_TOKEN: "tok_test_123" };
    // The second file can't be written (its path leaves the folder), after the first one was.
    const server = createMockAldusServer({
      initialFiles: {
        "manuscript/ch01.md": { content: "# One\n", contentType: "text/markdown" },
        "manuscript/../../outside.md": { content: "no\n", contentType: "text/markdown" },
      },
    });

    const fresh = await execCli(["init", server.bookId, "--dir", "new/book", "--api", server.apiUrl], { cwd, env, fetch: server.fetch });
    expect(fresh.code).toBe(1);
    expect(fresh.stderr).toContain("Refusing to write unsafe relative path");
    expect(readdirSync(cwd)).toEqual([]);

    // In a folder that was already there, the author's own files stay and only init's are removed.
    await mkdir(path.join(cwd, "mine", "notes"), { recursive: true });
    await writeFile(path.join(cwd, "mine", "notes", "ideas.md"), "keep me\n");
    const held = await execCli(["init", server.bookId, "--dir", "mine", "--api", server.apiUrl], { cwd, env, fetch: server.fetch });
    expect(held.code).toBe(1);
    expect(readdirSync(path.join(cwd, "mine"))).toEqual(["notes"]);
    expect(await readFile(path.join(cwd, "mine", "notes", "ideas.md"), "utf8")).toBe("keep me\n");
    expect(existsSync(path.join(cwd, "outside.md"))).toBe(false);
  });

  it("runner tells an unsigned assistant to carry on without it, in text and in --json", async () => {
    const dir = await makeTempDir();
    const env = { ALDUS_HOME: await makeTempDir("aldus-home-") };
    const never: typeof fetch = async (input) => {
      throw new Error(`nothing should be asked of ${String(input)}`);
    };

    const said = await execCli(["runner"], { cwd: dir, env, fetch: never });
    expect(said.code).toBe(1);
    expect(said.stdout).toBe("");
    const message = said.stderr.trim();
    expect(message).toBe(
      "You're not signed in to Aldus: run `aldus login` first (it opens the browser and needs the author's click). On unattended work, carry on without the runner: Aldus's own machine does the work.",
    );

    const asJson = await execCli(["runner", "--json"], { cwd: dir, env, fetch: never });
    expect(asJson.code).toBe(1);
    expect(JSON.parse(asJson.stdout)).toEqual({ ok: false, error: "not_signed_in", message });
  });

  it("promises of the runner only what is true: quick for looks and small layouts, and Aldus chooses", async () => {
    const dir = await makeTempDir();
    const help = (await execCli(["--help"], { cwd: dir })).stdout;
    const links = { book: "b", write: "w", pages: "p", pictures: "i", cover: "c", listing: "l", publish: "u" };
    const rules = agentsMarkdown({ bookId: "book_1", links });
    const readme = await readFile(path.join(PKG_ROOT, "README.md"), "utf8");

    expect(help).toContain("Let Aldus use this computer for its heavy work (looks, cover pictures, layouts) when that is quicker");
    expect(rules).toContain("looks at pages, cover pictures and small layouts take seconds here");
    expect(rules).toContain("stays on\n   Aldus's own machine when sending them from here would take longer");
    expect(rules).toContain("carry on without it: sign-in needs the author's click");
    expect(readme).toContain("Aldus chooses by itself.");
    for (const text of [help, rules, readme]) {
      // Not every layout or build runs here, and not all of them take seconds.
      expect(text).not.toMatch(/making the files\), in seconds|your computer does\s+that work instead|that happens on this computer|print files\) until Ctrl-C/);
      expect(text).not.toMatch(/\bMac\b/);
    }
  });
});
