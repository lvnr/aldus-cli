import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";

export const LOCK_SCHEMA_VERSION = 1 as const;
export const LOCK_DIR = ".aldus";
export const LOCK_REL_PATH = ".aldus/lock.json";
export const MAX_PATH_CHARS = 1_000;

/**
 * Canonical ignore rules for local-first Aldus book workspaces.
 * Derived build/proof/release outputs and local metadata are NEVER tracked or pushed.
 */
export const CANONICAL_IGNORE_LIST = [
  ".aldus/",
  "build/",
  "proofs/",
  "release/",
  "design/interior-pages.zip",
  "design/book.matenadar.json",
  "AGENTS.md",
  "CLAUDE.md",
  ".git/",
  "node_modules/",
  ".DS_Store",
  "Thumbs.db",
] as const;

const IGNORED_ROOT_DIRS = new Set([".aldus", "build", "proofs", "release", ".git", "node_modules"]);
const IGNORED_ANY_SEGMENT = new Set([".aldus", ".git", "node_modules"]);
/** `AGENTS.md` and `CLAUDE.md` at the root are the assistant's working rules (`aldus init`), never the book's. */
const IGNORED_EXACT_PATHS = new Set(["design/interior-pages.zip", "design/book.matenadar.json", "AGENTS.md", "CLAUDE.md"]);
const IGNORED_BASENAMES = new Set([".DS_Store", "Thumbs.db"]);

const CONTENT_TYPES: Record<string, string> = {
  md: "text/markdown",
  markdown: "text/markdown",
  txt: "text/plain",
  csv: "text/csv",
  html: "text/html",
  css: "text/css",
  xml: "application/xml",
  yaml: "application/yaml",
  yml: "application/yaml",
  json: "application/json",
  jsonl: "application/jsonl",
  typ: "text/plain",
  py: "text/x-python",
  js: "text/javascript",
  pdf: "application/pdf",
  epub: "application/epub+zip",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
  tif: "image/tiff",
  tiff: "image/tiff",
  ttf: "font/ttf",
  otf: "font/otf",
  woff2: "font/woff2",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  mp4: "video/mp4",
  zip: "application/zip",
};

export type LockFileEntry = {
  sha256: string;
  bytes: number;
  contentType: string;
  storageId?: string;
  mtimeMs?: number;
};

export type LockFile = {
  schemaVersion: 1;
  bookId: string;
  workspaceId: string;
  apiUrl: string;
  baseRevision: number;
  lastSyncedAt: string | null;
  files: Record<string, LockFileEntry>;
};

export type ScannedFile = {
  path: string;
  sha256: string;
  bytes: number;
  contentType: string;
  mtimeMs: number;
};

export type WorkspaceScan = {
  tracked: Record<string, ScannedFile>;
  added: ScannedFile[];
  modified: ScannedFile[];
  deleted: string[];
  unchanged: ScannedFile[];
  dirty: boolean;
};

export type RequiredRefSource = {
  ref: string;
  from: string;
};

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Normalizes a workspace-relative path to match BookObject `machinePath` rules.
 * Returns null if the path is absolute, empty, contains NUL bytes, or escapes the folder.
 */
export function normalizeRelPath(raw: string): string | null {
  if (typeof raw !== "string") return null;

  const cleaned = raw.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/").replace(/\/$/, "");
  if (!cleaned || cleaned.length > MAX_PATH_CHARS || cleaned.startsWith("/") || cleaned.includes("\0")) {
    return null;
  }

  const segments = cleaned.split("/");
  if (segments.some((seg) => seg === ".." || seg === "." || seg === "")) {
    return null;
  }

  return cleaned;
}

/** Determines MIME content type from a relative path's extension (matching machine-records.ts). */
export function contentTypeForPath(relPath: string): string {
  const base = relPath.split("/").pop() ?? "";
  if (!base.includes(".")) return "application/octet-stream";
  const ext = base.split(".").pop()!.toLowerCase();
  return CONTENT_TYPES[ext] ?? "application/octet-stream";
}

/** Computes lowercase hex SHA-256 of raw bytes. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Returns true if the repo-relative path matches Aldus's canonical ignore list. */
export function isIgnoredPath(rawPath: string): boolean {
  const cleaned = rawPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/").replace(/\/$/, "");
  if (!cleaned) return true;

  if (IGNORED_EXACT_PATHS.has(cleaned)) return true;

  const segments = cleaned.split("/");
  const first = segments[0] ?? "";
  const last = segments[segments.length - 1] ?? "";

  if (IGNORED_ROOT_DIRS.has(first)) return true;
  if (IGNORED_BASENAMES.has(last)) return true;
  if (segments.some((seg) => IGNORED_ANY_SEGMENT.has(seg))) return true;

  return false;
}

export function lockFilePath(dir: string): string {
  return path.join(dir, LOCK_DIR, "lock.json");
}

/** Reads `.aldus/lock.json` from a local book directory, returning null if absent. */
export async function readLock(dir: string): Promise<LockFile | null> {
  const target = lockFilePath(dir);
  let raw: string;
  try {
    raw = await readFile(target, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }

  const parsed = JSON.parse(raw) as Partial<LockFile> | null;
  if (
    !parsed ||
    typeof parsed !== "object" ||
    parsed.schemaVersion !== LOCK_SCHEMA_VERSION ||
    typeof parsed.bookId !== "string" ||
    typeof parsed.workspaceId !== "string" ||
    typeof parsed.apiUrl !== "string" ||
    typeof parsed.baseRevision !== "number" ||
    !Number.isInteger(parsed.baseRevision) ||
    !parsed.files ||
    typeof parsed.files !== "object"
  ) {
    throw new Error(`Invalid lock file at ${target}.`);
  }

  return {
    schemaVersion: 1,
    bookId: parsed.bookId,
    workspaceId: parsed.workspaceId,
    apiUrl: parsed.apiUrl,
    baseRevision: parsed.baseRevision,
    lastSyncedAt: typeof parsed.lastSyncedAt === "string" ? parsed.lastSyncedAt : null,
    files: parsed.files,
  };
}

/** Reads `.aldus/lock.json` or throws an actionable initialization error. */
export async function requireLock(dir: string): Promise<LockFile> {
  const lock = await readLock(dir);
  if (!lock) {
    throw new Error(`No Aldus workspace found in ${dir} (missing ${LOCK_REL_PATH}). Run \`aldus init <bookId>\` first.`);
  }
  return lock;
}

/** Atomically writes `.aldus/lock.json` with deterministic sorted file keys. */
export async function writeLock(dir: string, lock: LockFile): Promise<void> {
  const lockDir = path.join(dir, LOCK_DIR);
  await mkdir(lockDir, { recursive: true });

  const sortedFiles: Record<string, LockFileEntry> = {};
  for (const key of Object.keys(lock.files).sort(compareLex)) {
    const entry = lock.files[key];
    if (entry) sortedFiles[key] = entry;
  }

  const normalized: LockFile = {
    schemaVersion: 1,
    bookId: lock.bookId,
    workspaceId: lock.workspaceId,
    apiUrl: lock.apiUrl,
    baseRevision: lock.baseRevision,
    lastSyncedAt: lock.lastSyncedAt,
    files: sortedFiles,
  };

  const target = lockFilePath(dir);
  const tmp = path.join(lockDir, `.lock.json.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
  await writeFile(tmp, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
  await rename(tmp, target);
}

async function walkTrackedFiles(rootDir: string, currentRel: string, out: string[]): Promise<void> {
  const currentAbs = currentRel ? path.join(rootDir, currentRel) : rootDir;
  const entries = await readdir(currentAbs, { withFileTypes: true });
  entries.sort((a, b) => compareLex(a.name, b.name));

  for (const entry of entries) {
    const rel = currentRel ? `${currentRel}/${entry.name}` : entry.name;
    if (isIgnoredPath(rel)) continue;

    if (entry.isDirectory()) {
      await walkTrackedFiles(rootDir, rel, out);
    } else if (entry.isFile()) {
      const normalized = normalizeRelPath(rel);
      if (normalized) out.push(normalized);
    }
  }
}

/**
 * Deterministically scans tracked workspace files, computes SHA-256 digests,
 * and diffs against `.aldus/lock.json` (or an explicitly provided LockFile).
 */
export async function scanWorkspace(dir: string, lockOverride?: LockFile | null): Promise<WorkspaceScan> {
  const lock = lockOverride === undefined ? await readLock(dir) : lockOverride;
  const relPaths: string[] = [];
  await walkTrackedFiles(dir, "", relPaths);
  relPaths.sort(compareLex);

  const tracked: Record<string, ScannedFile> = {};
  for (const relPath of relPaths) {
    const absPath = path.join(dir, ...relPath.split("/"));
    const [bytesBuf, info] = await Promise.all([readFile(absPath), stat(absPath)]);
    const data = new Uint8Array(bytesBuf.buffer, bytesBuf.byteOffset, bytesBuf.byteLength);
    tracked[relPath] = {
      path: relPath,
      sha256: sha256Hex(data),
      bytes: data.byteLength,
      contentType: contentTypeForPath(relPath),
      mtimeMs: Math.round(info.mtimeMs),
    };
  }

  const lockedFiles = lock?.files ?? {};
  const added: ScannedFile[] = [];
  const modified: ScannedFile[] = [];
  const unchanged: ScannedFile[] = [];
  const deleted: string[] = [];

  for (const relPath of relPaths) {
    const scanned = tracked[relPath]!;
    const locked = lockedFiles[relPath];
    if (!locked) {
      added.push(scanned);
    } else if (locked.sha256 !== scanned.sha256) {
      modified.push(scanned);
    } else {
      unchanged.push(scanned);
    }
  }

  for (const lockedPath of Object.keys(lockedFiles).sort(compareLex)) {
    if (isIgnoredPath(lockedPath)) continue;
    if (!Object.hasOwn(tracked, lockedPath)) {
      deleted.push(lockedPath);
    }
  }

  const dirty = added.length > 0 || modified.length > 0 || deleted.length > 0;
  return { tracked, added, modified, deleted, unchanged, dirty };
}

const REMOTE_OR_SPECIAL_URL = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i;

const KNOWN_ASSET_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "svg",
  "tif",
  "tiff",
  "bmp",
  "avif",
  "pdf",
  "eps",
  "ttf",
  "otf",
  "woff",
  "woff2",
  "ttc",
  "md",
  "markdown",
  "txt",
  "json",
  "html",
  "css",
  "xml",
  "csv",
  "yaml",
  "yml",
  "mp3",
  "wav",
  "mp4",
]);

const FONT_EXTENSIONS = new Set(["ttf", "otf", "woff", "woff2", "ttc"]);

const EXPLICIT_ASSET_KEYS = new Set([
  "src",
  "image",
  "imagepath",
  "imagesrc",
  "coverimage",
  "frontcover",
  "backcover",
  "spineimage",
  "backgroundimage",
  "assetpath",
  "filepath",
  "manuscriptpath",
  "fontfile",
  "fontpath",
  "svg",
  "thumbnail",
  "artwork",
  "illustration",
]);

const GENERIC_ASSET_KEYS = new Set([
  "file",
  "path",
  "href",
  "source",
  "cover",
  "picture",
  "icon",
  "logo",
  "watermark",
  "background",
  "asset",
  "manuscript",
  "document",
]);

function stripQueryAndFragment(raw: string): string {
  const withoutHash = raw.split("#")[0] ?? "";
  const withoutQuery = withoutHash.split("?")[0] ?? "";
  return withoutQuery.trim();
}

function decodeSafe(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function extensionOf(value: string): string | null {
  const base = value.split("/").pop() ?? "";
  if (!base.includes(".")) return null;
  return base.split(".").pop()!.toLowerCase();
}

function looksLikeLocalAssetPath(value: string, strictExtension: boolean): boolean {
  const cleaned = stripQueryAndFragment(value);
  if (!cleaned || REMOTE_OR_SPECIAL_URL.test(cleaned)) return false;
  if (cleaned.includes("\n") || cleaned.includes("\r")) return false;

  const ext = extensionOf(cleaned);
  if (ext && KNOWN_ASSET_EXTENSIONS.has(ext)) return true;
  if (strictExtension) return false;
  return cleaned.includes("/") && !cleaned.includes(" ");
}

function resolveReferencedPath(rawTarget: string, sourceFile: string, trackedSet: Set<string>): string | null {
  let target = rawTarget.trim();
  if (target.startsWith("<") && target.endsWith(">")) {
    target = target.slice(1, -1).trim();
  }
  target = decodeSafe(stripQueryAndFragment(target));
  if (!target || REMOTE_OR_SPECIAL_URL.test(target)) return null;

  const normalizedInput = target.replace(/\\/g, "/");

  // Leading `/` means book-root-relative.
  if (normalizedInput.startsWith("/")) {
    const fromRoot = normalizeRelPath(normalizedInput.replace(/^\/+/, ""));
    return fromRoot && !isIgnoredPath(fromRoot) ? fromRoot : null;
  }

  const sourceDir = path.posix.dirname(sourceFile);

  // Explicit relative traversal (`./` or `../`) resolves against the referencing file's directory.
  if (normalizedInput.startsWith("./") || normalizedInput.startsWith("../")) {
    const joined = sourceDir === "." ? normalizedInput : path.posix.join(sourceDir, normalizedInput);
    const resolved = normalizeRelPath(path.posix.normalize(joined));
    return resolved && !isIgnoredPath(resolved) ? resolved : null;
  }

  const rootCandidate = normalizeRelPath(path.posix.normalize(normalizedInput));
  if (sourceDir === ".") {
    return rootCandidate && !isIgnoredPath(rootCandidate) ? rootCandidate : null;
  }

  const fileRelCandidate = normalizeRelPath(path.posix.normalize(path.posix.join(sourceDir, normalizedInput)));

  // Prefer whichever candidate actually exists in tracked files.
  if (fileRelCandidate && trackedSet.has(fileRelCandidate)) {
    return isIgnoredPath(fileRelCandidate) ? null : fileRelCandidate;
  }
  if (rootCandidate && trackedSet.has(rootCandidate)) {
    return isIgnoredPath(rootCandidate) ? null : rootCandidate;
  }

  // If missing: paths with a subdirectory (e.g. `art/diagram-01.png` referenced in `manuscript/ch01.md`
  // or `design/interior.json`) resolve from book root; bare filenames resolve alongside the source file.
  const chosen = normalizedInput.includes("/") ? rootCandidate : fileRelCandidate ?? rootCandidate;
  return chosen && !isIgnoredPath(chosen) ? chosen : null;
}

function stripFencedCodeBlocks(markdown: string): string {
  return markdown.replace(/(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n\2[ \t]*(?=\n|$)/g, "$1");
}

function extractMarkdownAssetTargets(markdown: string): string[] {
  const cleaned = stripFencedCodeBlocks(markdown);
  const targets: string[] = [];

  // Reference-style link definitions: [ref-id]: path/to/img.png "optional title"
  const refDefs = new Map<string, string>();
  const refDefRe = /^[ \t]{0,3}\[([^\]]+)\]:[ \t]*<?([^\s>]+)>?(?:[ \t]+["'(][^\n]*)?$/gm;
  for (const match of cleaned.matchAll(refDefRe)) {
    const id = match[1]?.trim().toLowerCase();
    const target = match[2]?.trim();
    if (id && target) refDefs.set(id, target);
  }

  // Inline markdown images: ![alt](path/to/img.png "title") or ![alt](<path with spaces.png>)
  const mdImageRe = /!\[[^\]]*\]\(\s*(<[^>]+>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
  for (const match of cleaned.matchAll(mdImageRe)) {
    const target = match[1];
    if (target) targets.push(target);
  }

  // Reference-style markdown images: ![alt][ref-id] or ![ref-id][]
  const mdRefImageRe = /!\[([^\]]*)\]\[([^\]]*)\]/g;
  for (const match of cleaned.matchAll(mdRefImageRe)) {
    const key = (match[2] || match[1] || "").trim().toLowerCase();
    const target = refDefs.get(key);
    if (target) targets.push(target);
  }

  // HTML <img ... src="..."> or src='...'
  const htmlImgRe = /<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>"']+))/gi;
  for (const match of cleaned.matchAll(htmlImgRe)) {
    const target = match[1] ?? match[2] ?? match[3];
    if (target) targets.push(target);
  }

  return targets;
}

function extractJsonAssetTargets(value: unknown, parentKey: string | null, out: string[]): void {
  if (typeof value === "string") {
    if (!parentKey) return;
    const key = parentKey.toLowerCase();
    if (key === "font" || key === "fonts" || key === "family" || key === "fontfiles") {
      const ext = extensionOf(stripQueryAndFragment(value));
      if (ext && FONT_EXTENSIONS.has(ext)) {
        out.push(value);
      }
      return;
    }
    if (EXPLICIT_ASSET_KEYS.has(key)) {
      if (looksLikeLocalAssetPath(value, false)) out.push(value);
      return;
    }
    if (GENERIC_ASSET_KEYS.has(key)) {
      if (looksLikeLocalAssetPath(value, true)) out.push(value);
      return;
    }
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      extractJsonAssetTargets(item, parentKey, out);
    }
    return;
  }

  if (value && typeof value === "object") {
    for (const [k, child] of Object.entries(value)) {
      extractJsonAssetTargets(child, k, out);
    }
  }
}

function isBookMetadataJson(relPath: string): boolean {
  const base = (relPath.split("/").pop() ?? "").toLowerCase();
  return base === "interior.json" || base === "book.json" || base === "cover.json";
}

function isMarkdownFile(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".markdown");
}

/**
 * Scans Markdown files and `interior.json` / `book.json` / `cover.json` files
 * and returns every referenced local asset along with its referencing source file.
 */
export async function extractRequiredRefsDetailed(
  dir: string,
  trackedFiles?: Record<string, Pick<ScannedFile, "path"> | LockFileEntry> | readonly string[],
): Promise<RequiredRefSource[]> {
  let trackedPaths: string[];
  if (Array.isArray(trackedFiles)) {
    trackedPaths = [...trackedFiles].sort(compareLex);
  } else if (trackedFiles && typeof trackedFiles === "object") {
    trackedPaths = Object.keys(trackedFiles).sort(compareLex);
  } else {
    const discovered: string[] = [];
    await walkTrackedFiles(dir, "", discovered);
    trackedPaths = discovered.sort(compareLex);
  }

  const trackedSet = new Set(trackedPaths);
  const found: RequiredRefSource[] = [];
  const seenPairs = new Set<string>();

  const record = (ref: string, from: string) => {
    const key = `${ref}\0${from}`;
    if (seenPairs.has(key)) return;
    seenPairs.add(key);
    found.push({ ref, from });
  };

  for (const relPath of trackedPaths) {
    if (isIgnoredPath(relPath)) continue;
    const absPath = path.join(dir, ...relPath.split("/"));

    if (isMarkdownFile(relPath)) {
      const content = await readFile(absPath, "utf8");
      for (const rawTarget of extractMarkdownAssetTargets(content)) {
        const resolved = resolveReferencedPath(rawTarget, relPath, trackedSet);
        if (resolved) record(resolved, relPath);
      }
      continue;
    }

    if (isBookMetadataJson(relPath)) {
      const raw = await readFile(absPath, "utf8");
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      const targets: string[] = [];
      extractJsonAssetTargets(parsed, null, targets);
      for (const rawTarget of targets) {
        const resolved = resolveReferencedPath(rawTarget, relPath, trackedSet);
        if (resolved) record(resolved, relPath);
      }
    }
  }

  found.sort((a, b) => compareLex(a.ref, b.ref) || compareLex(a.from, b.from));
  return found;
}

/**
 * Scans Markdown files (`![...](path)`, `<img src="path">`) and
 * `interior.json` / `book.json` / `cover.json` asset paths, returning sorted,
 * deduplicated, normalized repo-relative paths of all referenced local assets.
 */
export async function extractRequiredRefs(
  dir: string,
  trackedFiles?: Record<string, Pick<ScannedFile, "path"> | LockFileEntry> | readonly string[],
): Promise<string[]> {
  const detailed = await extractRequiredRefsDetailed(dir, trackedFiles);
  return [...new Set(detailed.map((item) => item.ref))].sort(compareLex);
}

/** Filters required refs to those absent from the tracked workspace file set. */
export function findMissingRefs(
  requiredRefs: readonly string[],
  trackedFiles: Record<string, unknown> | ReadonlySet<string>,
): string[] {
  const has = (p: string) => (trackedFiles instanceof Set ? trackedFiles.has(p) : Object.hasOwn(trackedFiles, p));
  return requiredRefs.filter((ref) => !has(ref)).sort(compareLex);
}
