import { access, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { aldusHomeDir, normalizeApiUrl } from "./auth.js";
import {
  CannotApplyError,
  chaptersDesignMessage,
  missingTrimMessage,
  NO_DESIGN_MESSAGE,
  readBookFacts,
  readPageDesign,
  replayEdits,
} from "./design.js";
import { ALDUS_TYPE_LIBRARY, type AskAldusForFonts, familiesIn, familiesNotFound, fontCacheDir, fontFamiliesOf, libraryFacesOf, loadLibraryFonts, plainFontIssues, readBookFonts, readOwnFace, type StandIn, standInNote, type TypeLibrary, writeBookFonts } from "./fonts.js";
import { readLock, sha256Hex } from "./lock.js";

/** Matches `src/vision/engine/revision.ts` (`public/matenadar/<first 12>/matenadar.wasm`). */
export const MATENADAR_WASM_REVISION = "076b718c541b8cd4e19f5ff17040f0d94315b90f";
export const MATENADAR_WASM_SHORT_REV = MATENADAR_WASM_REVISION.slice(0, 12);
export const SOFT_PPI = 200;

type MatenadarExports = {
  memory: WebAssembly.Memory;
  mt_alloc(len: number): number;
  mt_result_ptr(): number;
  mt_result_len(): number;
  mt_font(ptr: number, len: number): number;
  mt_file(pathPtr: number, pathLen: number, dataPtr: number, dataLen: number): number;
  mt_call(ptr: number, len: number): number;
};

export type Issue = {
  severity: "error" | "warning" | "info";
  code: string;
  page?: number | null;
  node?: string | null;
  message: string;
};

export type PageInfo = {
  page: number;
  label: string;
  side: "recto" | "verso";
  item?: string | null;
  master?: string | null;
  trim: { w: number; h: number };
  bleed: { top: number; right: number; bottom: number; left: number };
  margins: { top: number; bottom: number; inside: number; outside: number } | null;
};

export type FaceUsed = {
  family: string;
  weight: number;
  italic: boolean;
  stretch: number;
  pages: number[];
};

export type Opened = {
  pages: number;
  problems?: unknown[];
  warnings?: unknown[];
  diagnostics: Issue[];
};

export type CheckOptions = {
  safe?: string;
  gutter?: string;
  min_ppi?: number;
};

export class MatenadarEngineError extends Error {
  readonly status: 400 | 500 | 501;

  constructor(message: string, status: 400 | 500 | 501 = 400) {
    super(message);
    this.name = "MatenadarEngineError";
    this.status = status;
  }
}

function printResolutionIssues<T extends { code: string; severity: string }>(
  issues: readonly T[],
  minimum = SOFT_PPI,
): T[] {
  return issues.map((issue) =>
    issue.code === "low-resolution" && minimum <= SOFT_PPI ? { ...issue, severity: "warning" } : issue,
  );
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Low-level wrapper around `matenadar.wasm`, matching `src/lib/machine/engine.ts` exactly:
 * `mt_alloc` -> copy bytes -> `mt_font` / `mt_file` / `mt_call` -> read `mt_result_ptr`/`mt_result_len`.
 */
export class MatenadarEngine {
  private readonly x: MatenadarExports;
  private minimumPpi = SOFT_PPI;

  constructor(exportsObj: MatenadarExports) {
    this.x = exportsObj;
  }

  /** Adds a font file; returns how many faces it holds. */
  addFont(data: Uint8Array): number {
    const [ptr, len] = this.put(data);
    return (this.done(this.x.mt_font(ptr, len), "json") as { faces: number }).faces;
  }

  /** Adds a picture or drawing at `filePath` under the document's root. */
  addFile(filePath: string, data: Uint8Array): void {
    const [pathPtr, pathLen] = this.put(encoder.encode(filePath));
    const [dataPtr, dataLen] = this.put(data);
    this.done(this.x.mt_file(pathPtr, pathLen, dataPtr, dataLen), "json");
  }

  /** Returns the font folders and files a document names. */
  assets(doc: unknown): { fonts: string[]; files: string[] } {
    return this.call("assets", { doc }) as { fonts: string[]; files: string[] };
  }

  /** Opens and lays out a Matenadar document. */
  open(doc: unknown, check?: CheckOptions): Opened {
    const options = { min_ppi: SOFT_PPI, ...check };
    this.minimumPpi = options.min_ppi;
    const opened = this.call("open", { doc, check: options }) as Opened;
    return {
      ...opened,
      diagnostics: printResolutionIssues(opened.diagnostics ?? [], this.minimumPpi),
    };
  }

  /** Returns the font families loaded into this engine instance. */
  families(): string[] {
    return this.call("fonts", {}) as string[];
  }

  pages(): PageInfo[] {
    return this.call("pages", {}) as PageInfo[];
  }

  spreads(): number[][] {
    return this.call("spreads", {}) as number[][];
  }

  svg(page: number, bleed = false): string {
    return this.call("svg", { page, bleed }, "text") as string;
  }

  png(page: number, options: { dpi?: number; scale?: number; bleed?: boolean } = {}): Uint8Array {
    return this.call(
      "png",
      { page, dpi: options.dpi, scale: options.scale, bleed: options.bleed ?? false },
      "bytes",
    ) as Uint8Array;
  }

  rgba(page: number, scale = 1, bleed = false): { width: number; height: number; data: Uint8Array } {
    const out = this.call("rgba", { page, scale, bleed }, "bytes") as Uint8Array;
    const head = new DataView(out.buffer, out.byteOffset, 8);
    return { width: head.getUint32(0, true), height: head.getUint32(4, true), data: out.subarray(8) };
  }

  pdf(): Uint8Array {
    return this.call("pdf", {}, "bytes") as Uint8Array;
  }

  fingerprint(): string[] {
    return this.call("fingerprint", {}) as string[];
  }

  fontsUsed(): FaceUsed[] {
    return this.call("fonts_used", {}) as FaceUsed[];
  }

  layout(pages?: number[]): unknown[] {
    return this.call("layout", pages ? { pages } : {}) as unknown[];
  }

  diagnostics(): Issue[] {
    return printResolutionIssues(this.call("diagnostics", {}) as Issue[], this.minimumPpi);
  }

  check(options: CheckOptions = {}): Issue[] {
    const check = { min_ppi: SOFT_PPI, ...options };
    return printResolutionIssues(this.call("check", check) as Issue[], check.min_ppi);
  }

  /** Applies a list of edits to the open document as one change; the engine refuses it whole or takes it whole. */
  apply(ops: readonly Record<string, unknown>[]): void {
    this.call("apply", { ops });
  }

  /** The open document as it stands, with the edits applied to it. */
  document(): Record<string, unknown> {
    return this.call("document", {}) as Record<string, unknown>;
  }

  call(
    method: string,
    params: Record<string, unknown>,
    kind: "json" | "text" | "bytes" = "json",
  ): unknown {
    const [ptr, len] = this.put(encoder.encode(JSON.stringify({ method, params })));
    return this.done(this.x.mt_call(ptr, len), kind);
  }

  private put(data: Uint8Array): [number, number] {
    const ptr = this.x.mt_alloc(data.length) >>> 0;
    new Uint8Array(this.x.memory.buffer, ptr, data.length).set(data);
    return [ptr, data.length];
  }

  private done(status: number, kind: "json" | "text" | "bytes"): unknown {
    const ptr = this.x.mt_result_ptr() >>> 0;
    const len = this.x.mt_result_len() >>> 0;
    const out = new Uint8Array(this.x.memory.buffer, ptr, len).slice();

    if (status !== 0) {
      const message = decoder.decode(out);
      throw new MatenadarEngineError(message, /unknown method/i.test(message) ? 501 : 400);
    }

    if (kind === "bytes") return out;
    const text = decoder.decode(out);
    return kind === "text" ? text : JSON.parse(text);
  }
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

export function wasmCachePath(
  revision = MATENADAR_WASM_REVISION,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return path.join(aldusHomeDir(env), "cache", "wasm", revision.slice(0, 12), "matenadar.wasm");
}

export { fontCacheDir };

export type ResolveWasmOptions = {
  wasmPath?: string;
  cwd?: string;
  revision?: string;
  env?: NodeJS.ProcessEnv;
  apiUrl?: string;
  wasmUrl?: string;
  /** The server-named SHA-256 of the WebAssembly; a download (or cached copy) that doesn't match is refused. */
  sha256?: string;
  fetch?: typeof fetch;
};

/** Reads the engine the server names (checkpoint `engine.matenadar`) into wasm options. */
export function engineWasmOptions(
  engine: { revision?: string; url?: string; sha256?: string } | null | undefined,
  apiUrl?: string,
): Pick<ResolveWasmOptions, "revision" | "wasmUrl" | "sha256"> {
  const revision = typeof engine?.revision === "string" && /^[0-9a-f]{12,64}$/i.test(engine.revision) ? engine.revision : null;
  if (!revision) return {};
  let wasmUrl: string | undefined;
  if (typeof engine?.url === "string" && engine.url.trim()) {
    try {
      wasmUrl = new URL(engine.url.trim(), apiUrl ? `${normalizeApiUrl(apiUrl)}/` : undefined).toString();
    } catch {
      wasmUrl = undefined;
    }
  }
  const sha256 = typeof engine?.sha256 === "string" && /^[0-9a-f]{64}$/i.test(engine.sha256) ? engine.sha256.toLowerCase() : undefined;
  return { revision, ...(wasmUrl ? { wasmUrl } : {}), ...(sha256 ? { sha256 } : {}) };
}

async function cachedCopyMatches(target: string, sha256: string | undefined): Promise<boolean> {
  if (!sha256) return true;
  const sidecar = `${target}.sha256`;
  const noted = await readFile(sidecar, "utf8").then((t) => t.trim()).catch(() => null);
  if (noted === sha256) return true;
  const buf = await readFile(target).catch(() => null);
  if (!buf) return false;
  const actual = sha256Hex(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  if (actual !== sha256) return false;
  await writeFile(sidecar, `${actual}\n`, "utf8").catch(() => undefined);
  return true;
}

/**
 * Finds or downloads `matenadar.wasm`:
 * 1. Explicit `options.wasmPath`
 * 2. `ALDUS_MATENADAR_WASM` (or `MACHINE_MATENADAR_WASM`) env var
 * 3. Bundled `packages/aldus-cli/wasm/matenadar.wasm` (built-in revision only)
 * 4. Repo `public/matenadar/<rev12>/matenadar.wasm` (searching upward from cwd and package root)
 * 5. Local cache `~/.aldus/cache/wasm/<rev12>/matenadar.wasm` (checked against `sha256` when given)
 * 6. Downloads once into the local cache from `wasmUrl`, else `<apiUrl>/matenadar/<rev12>/matenadar.wasm`.
 */
export async function resolveWasmPath(options: ResolveWasmOptions = {}): Promise<string> {
  const env = options.env ?? process.env;
  const revision = options.revision ?? MATENADAR_WASM_REVISION;
  const shortRev = revision.slice(0, 12);

  if (options.wasmPath?.trim()) {
    const explicit = path.resolve(options.wasmPath.trim());
    if (await fileExists(explicit)) return explicit;
    throw new Error(`matenadar.wasm not found at explicit path: ${explicit}`);
  }

  const envPath = env.ALDUS_MATENADAR_WASM?.trim() || env.MACHINE_MATENADAR_WASM?.trim();
  if (envPath) {
    const resolved = path.resolve(envPath);
    if (await fileExists(resolved)) return resolved;
    throw new Error(`matenadar.wasm not found at ALDUS_MATENADAR_WASM=${resolved}`);
  }

  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const candidates: string[] =
    revision === MATENADAR_WASM_REVISION ? [path.join(pkgRoot, "wasm", "matenadar.wasm")] : [];

  const searchRoots = [path.resolve(options.cwd ?? process.cwd()), pkgRoot];
  for (const start of searchRoots) {
    let cur = start;
    for (let depth = 0; depth < 5; depth += 1) {
      candidates.push(path.join(cur, "public", "matenadar", shortRev, "matenadar.wasm"));
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }

  for (const candidate of candidates) {
    if ((await fileExists(candidate)) && (await cachedCopyMatches(candidate, options.sha256))) return candidate;
  }

  const cached = wasmCachePath(revision, env);
  if ((await fileExists(cached)) && (await cachedCopyMatches(cached, options.sha256))) return cached;

  const downloadUrl =
    options.wasmUrl?.trim() ||
    (options.apiUrl?.trim() ? `${normalizeApiUrl(options.apiUrl)}/matenadar/${shortRev}/matenadar.wasm` : null);

  if (downloadUrl) {
    const fetchImpl = options.fetch ?? globalThis.fetch;
    const response = await fetchImpl(downloadUrl);
    if (!response.ok) {
      throw new Error(`Failed to download matenadar.wasm from ${downloadUrl} (status ${response.status}).`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const actual = sha256Hex(bytes);
    if (options.sha256 && actual !== options.sha256) {
      throw new Error(
        `The layout engine downloaded from ${downloadUrl} is damaged (SHA-256 ${actual.slice(0, 12)}…, expected ${options.sha256.slice(0, 12)}…). Try again.`,
      );
    }
    await mkdir(path.dirname(cached), { recursive: true });
    const tmp = `${cached}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await writeFile(tmp, bytes);
    await rename(tmp, cached);
    await writeFile(`${cached}.sha256`, `${actual}\n`, "utf8").catch(() => undefined);
    return cached;
  }

  throw new Error(
    `Could not locate matenadar.wasm (rev ${shortRev}). Set ALDUS_MATENADAR_WASM or place it at ${cached}.`,
  );
}

const compiledModules = new Map<string, Promise<WebAssembly.Module>>();

/** Compiles `matenadar.wasm` once per resolved path and caches the `WebAssembly.Module`. */
export async function loadWasmModule(options: ResolveWasmOptions = {}): Promise<{
  wasmPath: string;
  module: WebAssembly.Module;
}> {
  const resolvedPath = await resolveWasmPath(options);
  let pending = compiledModules.get(resolvedPath);
  if (!pending) {
    pending = readFile(resolvedPath).then((buf) => WebAssembly.compile(buf));
    pending.catch(() => {
      compiledModules.delete(resolvedPath);
    });
    compiledModules.set(resolvedPath, pending);
  }
  return { wasmPath: resolvedPath, module: await pending };
}

/** Instantiates a fresh `MatenadarEngine` from the cached compiled WASM module. */
export async function createMatenadarEngine(options: ResolveWasmOptions = {}): Promise<MatenadarEngine> {
  const { module } = await loadWasmModule(options);
  const instance = await WebAssembly.instantiate(module, {});
  return new MatenadarEngine(instance.exports as unknown as MatenadarExports);
}

const FONT_EXT_RE = /\.(?:ttf|otf|woff2|ttc)$/i;

async function collectFontFilesInDir(dir: string, out: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectFontFilesInDir(full, out);
    } else if (entry.isFile() && FONT_EXT_RE.test(entry.name)) {
      out.push(full);
    }
  }
}

/** A font file of the book's own folder: it draws this book's pages only, and is never kept for another book. */
export type FolderFont = { file: string; sha256: string; bytes: Uint8Array; families: string[] };

/**
 * The font files of the book's own folder (`--font-dir`, the folders the design names, `fonts/`,
 * `design/fonts/`, `assets/fonts/`), each once, by its path in the folder. Read for this build
 * only: before 0.4.1 every one was also kept in `~/.aldus/cache/fonts/` and every later build
 * of any book loaded all of them, so one book's Newsreader set another's pages (7 Dec).
 */
export async function bookFolderFonts(
  bookDir: string,
  docFontDirs: readonly string[],
  extraFontDirs: readonly string[],
): Promise<FolderFont[]> {
  const seenHashes = new Set<string>();
  const found: FolderFont[] = [];

  const candidateDirs = [
    ...extraFontDirs.map((d) => path.resolve(bookDir, d)),
    ...docFontDirs.map((d) => path.resolve(bookDir, d)),
    path.join(bookDir, "fonts"),
    path.join(bookDir, "design", "fonts"),
    path.join(bookDir, "assets", "fonts"),
  ];

  const fontFiles: string[] = [];
  const visitedDirs = new Set<string>();
  for (const dir of candidateDirs) {
    if (visitedDirs.has(dir)) continue;
    visitedDirs.add(dir);
    await collectFontFilesInDir(dir, fontFiles);
  }

  for (const file of fontFiles) {
    const buf = await readFile(file).catch(() => null);
    if (!buf) continue;
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    const digest = sha256Hex(bytes);
    if (seenHashes.has(digest)) continue;
    seenHashes.add(digest);
    const rel = path.relative(bookDir, file).split(path.sep).join("/");
    found.push({ file: rel.startsWith("..") ? file : rel, sha256: digest, bytes, families: fontFamiliesOf(bytes) });
  }

  return found;
}

/** Where a family the pages are drawn in came from. */
export type FontSource = {
  family: string;
  /** `library`: Aldus's type library. `aldus`: the author's own fonts in Aldus. `folder`: this book's folder only (`files`). `stand-in`: none of its own was here. */
  from: "library" | "aldus" | "folder" | "stand-in";
  files?: string[];
};

/** A font file of the book's folder that was left out, and why. */
export type FontLeftOut = {
  file: string;
  /** The families of Aldus's type library it has: the library's own faces draw them, here as in Aldus. */
  families: string[];
};

export type PreviewPageEntry = {
  page: number;
  label: string;
  side: "recto" | "verso";
  fingerprint: string;
  png: string | null;
  svg: string | null;
  trim: { w: number; h: number };
};

export type PreviewManifest = {
  doc: string;
  engineRevision: string;
  builtAt: string;
  dpi: number;
  pageCount: number;
  pages: PreviewPageEntry[];
  spreads: number[][];
  fingerprints: string[];
  diagnostics: Issue[];
  facesUsed: FaceUsed[];
  missingFiles: string[];
  /** The families the design names that are not drawn here, and why; empty when every one is. */
  standIns?: StandIn[];
  /** One plain note about them, to say once; null when the pages are drawn in the design's own typefaces. */
  fontNote?: string | null;
  /** The families whose font files were fetched for this build (Aldus's type library's, the author's own). */
  fontsFetched?: string[];
  /** Those of them that came from Aldus, signed in; the rest came from their public sources. */
  fontsFromAldus?: string[];
  /** Where each family the pages are drawn in came from (`stand-in`: none of its own was here). */
  fontSources?: FontSource[];
  /** The folder's font files left out: their families are Aldus's own, which always draw them. */
  fontsLeftOut?: FontLeftOut[];
};

export type BuildLocalPagesOptions = {
  doc?: string;
  dpi?: number;
  scale?: number;
  format?: "png" | "svg" | "both";
  bleed?: boolean;
  pages?: number[];
  outDir?: string;
  check?: CheckOptions;
  wasmPath?: string;
  fontDirs?: string[];
  env?: NodeJS.ProcessEnv;
  apiUrl?: string;
  /** The engine the server names (checkpoint `engine.matenadar`); the built-in revision otherwise. */
  engine?: { revision?: string; url?: string; sha256?: string } | null;
  fetch?: typeof fetch;
  /** The book's trim in inches ("8.5x11"), for a design whose pages take it; the book's own settings otherwise. */
  trim?: string;
  /** The type library whose faces are fetched for the families the design names; Aldus's own when unset. */
  typeLibrary?: TypeLibrary;
  /** Asks Aldus for the font files that have no public source (families kept for older books, the author's own fonts), when someone is signed in. */
  aldusFonts?: AskAldusForFonts | null;
};

export type BuildLocalPagesResult = PreviewManifest & {
  previewDir: string;
  manifestPath: string;
  wasmPath: string;
  timings: Record<string, number>;
  /** "whole": a whole Matenadar document; "pages": a design that keeps its pages as its first edit. */
  designKind: "whole" | "pages";
  /** Edits kept on the design that were replayed over its pages. */
  appliedEdits: number;
  /** Kept edits that could not be applied here and were left out. */
  skippedEdits: number;
};

function padPageNumber(page: number, total: number): string {
  const width = total >= 1000 ? 4 : 3;
  return String(page).padStart(width, "0");
}

async function resolveDocPath(bookDir: string, explicitDoc?: string): Promise<{ rel: string; abs: string }> {
  if (explicitDoc?.trim()) {
    const abs = path.resolve(bookDir, explicitDoc.trim());
    if (!(await fileExists(abs))) {
      throw new Error(`Document file not found: ${explicitDoc} (${abs})`);
    }
    const rel = path.relative(bookDir, abs).replace(/\\/g, "/");
    return { rel, abs };
  }

  for (const candidate of ["design/interior.json", "interior.json"]) {
    const abs = path.join(bookDir, ...candidate.split("/"));
    if (await fileExists(abs)) {
      return { rel: candidate, abs };
    }
  }

  throw new Error(NO_DESIGN_MESSAGE);
}

async function readLocalAsset(bookDir: string, docDir: string, assetName: string): Promise<Uint8Array | null> {
  const normalized = assetName.replace(/\\/g, "/").replace(/^\.\//, "");
  const candidates = [
    path.resolve(bookDir, normalized),
    path.resolve(docDir, normalized),
  ];

  for (const candidate of candidates) {
    if (!candidate.startsWith(path.resolve(bookDir))) continue;
    try {
      const buf = await readFile(candidate);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } catch {
      // Try next candidate
    }
  }

  return null;
}

/**
 * Runs a local Matenadar WASM layout and preview render into `build/preview/` ($0 server cost).
 * Writes PNG/SVG renders and `build/preview/manifest.json`, returning diagnostics and per-page fingerprints.
 */
export async function buildLocalPages(
  bookDir: string,
  options: BuildLocalPagesOptions = {},
): Promise<BuildLocalPagesResult> {
  const rootDir = path.resolve(bookDir);
  const env = options.env ?? process.env;
  const dpi = options.dpi ?? 150;
  const format = options.format ?? "png";
  const bleed = options.bleed ?? false;
  const timings: Record<string, number> = {};
  let mark = performance.now();
  const lap = (name: string) => {
    const now = performance.now();
    timings[name] = Math.round(now - mark);
    mark = now;
  };

  const docLoc = await resolveDocPath(rootDir, options.doc);
  const docRaw = await readFile(docLoc.abs, "utf8");
  const kept = JSON.parse(docRaw) as unknown;
  const facts = await readBookFacts(rootDir, options.trim);
  const design = readPageDesign(kept, facts);

  if (design.kind === "chapters") {
    throw new Error(chaptersDesignMessage(docLoc.rel));
  }
  if (design.unsizedMasters.length > 0) {
    throw new Error(missingTrimMessage(docLoc.rel, facts, design.unsizedMasters));
  }

  let doc: unknown = design.document;

  const engineOptions = engineWasmOptions(options.engine, options.apiUrl);
  const engineRevision = engineOptions.revision ?? MATENADAR_WASM_REVISION;
  const { wasmPath: resolvedWasm, module } = await loadWasmModule({
    wasmPath: options.wasmPath,
    cwd: rootDir,
    env,
    apiUrl: options.apiUrl,
    ...engineOptions,
    fetch: options.fetch,
  });
  const instance = await WebAssembly.instantiate(module, {});
  const engine = new MatenadarEngine(instance.exports as unknown as MatenadarExports);
  lap("engine");

  const referenced = engine.assets(doc);
  const docDir = path.dirname(docLoc.abs);
  const missingFiles: string[] = [];

  for (const assetName of referenced.files) {
    const bytes = await readLocalAsset(rootDir, docDir, assetName);
    if (!bytes) {
      missingFiles.push(assetName);
      continue;
    }
    engine.addFile(assetName, bytes);
  }

  /*
   * The faces, in the order Aldus's own layout adds them, so the same document is set the same way here
   * and there. The layout engine draws a family's style with the first face added that fits it best, so:
   *   1. Aldus's type library first: a family it has is always drawn with its faces, whatever else this
   *      computer holds. A font file of the same family can never replace them.
   *   2. This book's own folder: its font files, for this book only (one of a library family is left out).
   *   3. The author's own fonts in Aldus: kept here for this book from an earlier build, else asked of Aldus.
   */
  const named = familiesIn(design.document);
  const hashes = new Set<string>();
  const askedOfLibrary = new Set<string>();
  const fontsFetched: string[] = [];
  const fontsFromAldus: string[] = [];
  const hadOf = new Set<string>();
  const notHad = new Map<string, StandIn & { partial: boolean }>();
  const sources = new Map<string, FontSource>();
  const fontsLeftOut: FontLeftOut[] = [];
  const isLibraryFamily = (family: string) => Boolean(libraryFacesOf(family, options.typeLibrary));
  const from = (family: string, source: FontSource["from"], file?: string) => {
    const key = family.trim().toLowerCase();
    const held = sources.get(key);
    if (held && held.from !== source) return;
    const files = file ? [...new Set([...(held?.files ?? []), file])].sort() : held?.files;
    sources.set(key, { family: held?.family ?? family.trim(), from: source, ...(files ? { files } : {}) });
  };
  const addFace = (sha256: string, bytes: Uint8Array): boolean => {
    if (hashes.has(sha256)) return false;
    hashes.add(sha256);
    try {
      engine.addFont(bytes);
      return true;
    } catch {
      // A file the engine can't read is left out; its family is then named as not drawn.
      return false;
    }
  };
  const bookFonts = await readBookFonts(rootDir);
  const ownGiven: { family: string; sha256: string }[] = [];
  const addLibraryFonts = async (families: readonly string[]): Promise<boolean> => {
    const held = options.aldusFonts ? new Set(engine.families().map((family) => family.toLowerCase())) : null;
    const fresh = families.filter(
      (family) => !askedOfLibrary.has(family.toLowerCase()) && (isLibraryFamily(family) || (held && !held.has(family.trim().toLowerCase()))),
    );
    for (const family of fresh) askedOfLibrary.add(family.toLowerCase());
    if (fresh.length === 0) return false;

    const library = await loadLibraryFonts(fresh, { env, fetch: options.fetch, library: options.typeLibrary, aldus: options.aldusFonts, have: new Set(hashes) });
    let added = false;
    for (const face of library.fonts) {
      if (addFace(face.sha256, face.bytes)) added = true;
    }
    for (const key of library.had) {
      const family = fresh.find((name) => name.trim().toLowerCase() === key) ?? key;
      if (isLibraryFamily(family)) from(libraryFacesOf(family, options.typeLibrary)![0]!.family, "library");
    }
    for (const face of library.own) from(face.family, "aldus");
    ownGiven.push(...library.own);
    fontsFetched.push(...library.fetched);
    fontsFromAldus.push(...library.fromAldus);
    for (const key of library.had) hadOf.add(key);
    for (const [key, item] of library.unavailable) notHad.set(key, item);
    return added;
  };

  // 1. Aldus's type library.
  await addLibraryFonts(named.filter(isLibraryFamily));

  // 2. This book's folder. `aldus pull` puts the author's own fonts in Aldus in its fonts/, as the lock says.
  const lock = await readLock(rootDir).catch(() => null);
  const pulledFonts = new Set(Object.entries(lock?.files ?? {}).filter(([file]) => file.startsWith("fonts/")).map(([, entry]) => entry.sha256));
  const libraryFace = new Map((options.typeLibrary ?? ALDUS_TYPE_LIBRARY).faces.map(([family, sha256]) => [sha256, family]));
  for (const font of await bookFolderFonts(rootDir, referenced.fonts, options.fontDirs ?? [])) {
    // One of the library's own files (its hash says so) is the library's face, wherever it lies.
    const asLibrary = libraryFace.get(font.sha256);
    if (asLibrary) {
      if (addFace(font.sha256, font.bytes)) {
        from(asLibrary, "library");
        hadOf.add(asLibrary.toLowerCase());
      }
      continue;
    }
    const standard = font.families.filter(isLibraryFamily);
    if (standard.length > 0) {
      fontsLeftOut.push({ file: font.file, families: [...new Set(standard.map((family) => libraryFacesOf(family, options.typeLibrary)![0]!.family))].sort() });
      continue;
    }
    if (addFace(font.sha256, font.bytes)) for (const family of font.families) from(family, pulledFonts.has(font.sha256) ? "aldus" : "folder", font.file);
  }

  // 3. The author's own fonts in Aldus: those Aldus gave this book before, kept here, then Aldus for the rest.
  const heldNow = new Set(engine.families().map((family) => family.toLowerCase()));
  for (const family of named) {
    const kept = Object.entries(bookFonts.fromAldus).find(([name]) => name.toLowerCase() === family.trim().toLowerCase());
    if (!kept || heldNow.has(family.trim().toLowerCase()) || isLibraryFamily(family)) continue;
    const faces = await Promise.all(kept[1].map(async (sha256) => ({ sha256, bytes: await readOwnFace(sha256, env) })));
    if (faces.some((face) => !face.bytes)) continue;
    for (const face of faces) addFace(face.sha256, face.bytes!);
    from(kept[0], "aldus");
    askedOfLibrary.add(family.toLowerCase());
    hadOf.add(family.trim().toLowerCase());
  }
  await addLibraryFonts(named);
  lap("assets");

  let opened!: Opened;
  let skippedEdits = 0;
  const layOut = () => {
    doc = design.document;
    opened = engine.open(doc, options.check);
    skippedEdits = 0;

    if (design.edits.length === 0) return;
    // The edits kept on the design, replayed over its pages as Aldus replays them, then the document opened again as edited.
    try {
      skippedEdits = replayEdits(
        (ops) => {
          try {
            engine.apply(ops);
          } catch (error) {
            if (error instanceof MatenadarEngineError && error.status === 501) throw new CannotApplyError(error.message);
            throw error;
          }
        },
        design.edits,
        design.batches,
      );
      if (skippedEdits < design.edits.length) {
        doc = engine.document();
        opened = { pages: engine.pages().length, diagnostics: engine.diagnostics() };
      }
    } catch (error) {
      if (!(error instanceof CannotApplyError) && !(error instanceof MatenadarEngineError)) throw error;
      // This engine can't replay them: none are applied, and the result says so.
      skippedEdits = design.edits.length;
      opened = engine.open(design.document, options.check);
    }
  };

  layOut();
  // A family named where the first reading didn't look (a kept edit): fetched now, and the pages laid out again.
  if (await addLibraryFonts(familiesNotFound(opened.diagnostics))) layOut();

  // What the pages could not be drawn in: the families the engine found no font for, and those fetched only in part.
  const namedAs = new Map(named.map((family) => [family.toLowerCase(), family]));
  const standIns: StandIn[] = [];
  const notFound = new Set(familiesNotFound(opened.diagnostics));
  for (const key of notFound) {
    const known = notHad.get(key);
    const inLibrary = libraryFacesOf(key, options.typeLibrary)?.[0]?.family;
    if (known) standIns.push({ family: known.family, why: known.why, ...(known.detail ? { detail: known.detail } : {}) });
    else standIns.push({ family: inLibrary ?? namedAs.get(key) ?? key, why: inLibrary || hadOf.has(key) ? "mismatch" : "unknown" });
  }
  for (const [key, item] of notHad) {
    if (item.partial && !notFound.has(key)) standIns.push({ family: item.family, why: item.why, ...(item.detail ? { detail: item.detail } : {}) });
  }
  standIns.sort((a, b) => a.family.localeCompare(b.family));
  const diagnostics = plainFontIssues(opened.diagnostics, standIns);

  const pageInfos = engine.pages();
  const spreads = engine.spreads();
  const fingerprints = engine.fingerprint();
  const facesUsed = engine.fontsUsed();
  // Where each family the pages are drawn in came from; a family with none of its own is a stand-in.
  const fontSources: FontSource[] = [...new Set(facesUsed.map((face) => face.family))]
    .sort((a, b) => a.localeCompare(b))
    .map((family): FontSource => sources.get(family.toLowerCase()) ?? { family, from: isLibraryFamily(family) ? "library" : "stand-in" });
  // The author's own fonts Aldus gave this book: kept for its next builds, for this book only.
  if (ownGiven.length > 0) {
    const record = { fromAldus: { ...bookFonts.fromAldus } };
    for (const face of ownGiven) {
      const key = Object.keys(record.fromAldus).find((name) => name.toLowerCase() === face.family.toLowerCase()) ?? face.family;
      record.fromAldus[key] = [...new Set([...(record.fromAldus[key] ?? []), face.sha256])];
    }
    await writeBookFonts(rootDir, record);
  }
  lap("layout");

  const previewDir = path.resolve(rootDir, options.outDir ?? path.join("build", "preview"));
  await mkdir(previewDir, { recursive: true });

  const requestedPages = options.pages
    ? options.pages.filter((n) => Number.isInteger(n) && n >= 1 && n <= opened.pages)
    : Array.from({ length: opened.pages }, (_, idx) => idx + 1);

  const previewPages: PreviewPageEntry[] = [];
  for (const pageNum of requestedPages) {
    const info = pageInfos[pageNum - 1];
    const stem = `page-${padPageNumber(pageNum, opened.pages)}`;
    let pngRel: string | null = null;
    let svgRel: string | null = null;

    if (format === "png" || format === "both") {
      const pngBytes = engine.png(pageNum, { dpi, scale: options.scale, bleed });
      const pngAbs = path.join(previewDir, `${stem}.png`);
      await writeFile(pngAbs, pngBytes);
      pngRel = path.relative(rootDir, pngAbs).replace(/\\/g, "/");
    }

    if (format === "svg" || format === "both") {
      const svgText = engine.svg(pageNum, bleed);
      const svgAbs = path.join(previewDir, `${stem}.svg`);
      await writeFile(svgAbs, svgText, "utf8");
      svgRel = path.relative(rootDir, svgAbs).replace(/\\/g, "/");
    }

    previewPages.push({
      page: pageNum,
      label: info?.label ?? String(pageNum),
      side: info?.side ?? (pageNum % 2 === 1 ? "recto" : "verso"),
      fingerprint: fingerprints[pageNum - 1] ?? "",
      png: pngRel,
      svg: svgRel,
      trim: info?.trim ?? { w: 0, h: 0 },
    });
  }
  lap("render");

  const manifest: PreviewManifest = {
    doc: docLoc.rel,
    engineRevision,
    builtAt: new Date().toISOString(),
    dpi,
    pageCount: opened.pages,
    pages: previewPages,
    spreads,
    fingerprints,
    diagnostics,
    facesUsed,
    missingFiles,
    standIns,
    fontNote: standInNote(standIns),
    fontsFetched: [...new Set(fontsFetched)].sort(),
    fontsFromAldus: [...new Set(fontsFromAldus)].sort(),
    fontSources,
    fontsLeftOut,
  };

  const manifestPath = path.join(previewDir, "manifest.json");
  const tmpManifest = path.join(previewDir, `.manifest.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
  await writeFile(tmpManifest, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  await rename(tmpManifest, manifestPath);

  return {
    ...manifest,
    previewDir,
    manifestPath,
    wasmPath: resolvedWasm,
    timings,
    designKind: design.kind,
    appliedEdits: design.edits.length - skippedEdits,
    skippedEdits,
  };
}
