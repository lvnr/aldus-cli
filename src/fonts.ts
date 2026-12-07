import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { inflateRawSync } from "node:zlib";

import { aldusHomeDir } from "./auth.js";
import { runnerFilesDir } from "./file-cache.js";
import { sha256Hex } from "./lock.js";
import { TYPE_LIBRARY_FACES, TYPE_LIBRARY_ZIPS } from "./type-library.js";
import { CLI_USER_AGENT } from "./version.js";

/*
 * The typefaces of a local page build.
 *
 * Aldus's own layout draws a book's pages with the faces of its type library: for every
 * family the design names, every face the library has of it. The library's files are open
 * fonts, each pinned by its SHA-256 to a public place (src/type-library.ts), so a build
 * here fetches the same files from the same places, with no sign-in, and checks each one's
 * hash. They are kept where `aldus runner` keeps the library's files
 * (`~/.aldus/cache/files/aldus-fonts/<sha256>`), so either finds what the other fetched.
 *
 * Two kinds of faces have no public place: the families Aldus keeps for older books (Lato,
 * Vollkorn, …) and an author's own fonts (Settings → Fonts in Aldus). Aldus's file store has
 * every one, so a signed-in build asks Aldus first (`GET /api/cli/fonts`) for each family it
 * does not hold, and turns to the public places for what Aldus did not give: when nobody is
 * signed in, when an older Aldus has no such route, or when it can't be asked now.
 *
 * A family that still can't be drawn here is never passed over in silence: the build names
 * it, says why, and says that its pages show a stand-in.
 */

/** The file store's workspace of the type library; its files sit under this name in the runner's cache. */
const FONT_LIBRARY_WORKSPACE = "aldus-fonts";
/** How many files are fetched at once. */
const FETCHES_AT_ONCE = 6;
/** The most families Aldus takes in one question. */
const FAMILIES_A_QUESTION = 40;
const FILE_TIMEOUT_MS = 20_000;
const ZIP_TIMEOUT_MS = 180_000;

export type LibraryFace = {
  family: string;
  sha256: string;
  bytes: number;
  /** The file's public address, `<zip address>#<path in the zip>`, or null for a face with no public address (Aldus gives its file to a signed-in build). */
  source: string | null;
};

/** A type library: its faces as src/type-library.ts lists them, and the SHA-256 of each zip they name. */
export type TypeLibrary = { faces: typeof TYPE_LIBRARY_FACES; zips: Readonly<Record<string, string>> };

/** Aldus's own (a test gives another). */
export const ALDUS_TYPE_LIBRARY: TypeLibrary = { faces: TYPE_LIBRARY_FACES, zips: TYPE_LIBRARY_ZIPS };

const byFamily = new WeakMap<TypeLibrary, Map<string, LibraryFace[]>>();

/** The library's faces of a family (any letter case); null when the library has no such family. */
export function libraryFacesOf(family: string, library: TypeLibrary = ALDUS_TYPE_LIBRARY): LibraryFace[] | null {
  let families = byFamily.get(library);
  if (!families) {
    families = new Map();
    for (const [name, sha256, bytes, source] of library.faces) {
      const key = name.toLowerCase();
      families.set(key, [...(families.get(key) ?? []), { family: name, sha256, bytes, source: source || null }]);
    }
    byFamily.set(library, families);
  }
  return families.get(family.trim().toLowerCase()) ?? null;
}

/**
 * Every family name a Matenadar document asks for: its font stacks, styles, spans and runs
 * (`font`, `fonts`, `family`), read as Aldus's own layout reads them.
 */
export function familiesIn(document: unknown): string[] {
  const found = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === "string" && value.trim()) found.add(value.trim());
    else if (Array.isArray(value)) for (const item of value) add(item);
  };
  const walk = (value: unknown, inFonts: boolean) => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item, inFonts);
    } else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        if (inFonts) add(child);
        if (key === "font" || key === "family") add(child);
        walk(child, key === "fonts" && !Array.isArray(child));
      }
    }
  };

  walk(document, false);

  // `font: "text"` names a stack of the design, not a family.
  const stacks = (document as { design?: { fonts?: Record<string, unknown> } } | null)?.design?.fonts;

  return [...found].filter((name) => !(stacks && Object.hasOwn(stacks, name)));
}

/** Why a family the design names is not drawn here. */
export type StandInWhy =
  /** Aldus has it, and its files could not be fetched now (from Aldus or from their public place). */
  | "download"
  /** Aldus has it and it has no public place: signing in would fetch it. */
  | "sign_in"
  /** Its files are here, but the layout engine finds no such family in them. */
  | "mismatch"
  /** The library has no such family and the folder has no font file of it; Aldus was not asked for the author's own fonts (nobody is signed in, or it could not be asked: `detail`). */
  | "unknown"
  /** Signed in, and Aldus has no such family: not in its library, not among the author's own fonts. */
  | "not_in_aldus";

export type StandIn = { family: string; why: StandInWhy; detail?: string };

/** A library face as read: its bytes, and the hash that names it. */
export type LoadedFace = { sha256: string; bytes: Uint8Array };

export type LibraryFontsResult = {
  /** The faces read, from this computer or fetched now. */
  fonts: LoadedFace[];
  /** The families fetched now, as Aldus names them. */
  fetched: string[];
  /** Those of them that came from Aldus (the rest came from their public places). */
  fromAldus: string[];
  /** The families some face was had of, in lower case. */
  had: Set<string>;
  /** The families that could not be had whole, by lower-case name; `partial` when some of their faces were had. */
  unavailable: Map<string, StandIn & { partial: boolean }>;
  /** The author's own faces Aldus gave (fetched now, or kept on this computer from before), by family as Aldus names it. */
  own: { family: string; sha256: string }[];
};

/** A face Aldus has of a family asked for, with a short-lived link to its file; `own` marks one of the author's own fonts. */
export type AldusFace = { family: string; sha256: string; url: string; bytes?: number; own?: boolean };

/**
 * What Aldus answers when asked for the faces of some families: the faces, or why it could
 * not be asked. `signed_out`: the sign-in has ended. `failed`: an older Aldus without the
 * route, or no answer now; `detail` says which in a few plain words.
 */
export type AldusFontsAnswer = { faces: AldusFace[] } | { faces: null; why: "signed_out" } | { faces: null; why: "failed"; detail: string };

/** Asks Aldus for the faces of some families, as whoever is signed in. */
export type AskAldusForFonts = (families: readonly string[]) => Promise<AldusFontsAnswer>;

/**
 * Asks through the tool's signed-in client, for a book's own workspace when the folder is a
 * book's, and puts every way the question can fail into plain words.
 */
export function aldusFontsFrom(
  api: { getFonts(families: readonly string[], bookId?: string | null): Promise<AldusFace[]> },
  bookId?: string | null,
): AskAldusForFonts {
  return async (families) => {
    try {
      return { faces: await api.getFonts(families, bookId) };
    } catch (error) {
      const status = typeof (error as { status?: unknown } | null)?.status === "number" ? (error as { status: number }).status : 0;
      const name = error instanceof Error ? error.name : "";
      if (status === 401) return { faces: null, why: "signed_out" };
      // An Aldus older than this tool has no such route.
      if (status === 404) return { faces: null, why: "failed", detail: "Aldus does not give font files to this tool yet" };
      if (status > 0) return { faces: null, why: "failed", detail: `Aldus answered ${status}` };
      if (name === "TimeoutError" || name === "AbortError") return { faces: null, why: "failed", detail: "Aldus took too long to answer" };
      return { faces: null, why: "failed", detail: "this computer could not reach Aldus" };
    }
  };
}

function libraryFontPath(sha256: string, env: NodeJS.ProcessEnv): string {
  return path.join(runnerFilesDir(env), FONT_LIBRARY_WORKSPACE, sha256);
}

/**
 * Where the author's own fonts fetched from Aldus are kept, each by its SHA-256. Only a book
 * whose builds were given a file reads it from here (its `.aldus/fonts.json` names it): a font
 * kept here never draws another book's pages (7 Dec: an earlier book's Newsreader did).
 */
export function fontCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(aldusHomeDir(env), "cache", "fonts");
}

/** An own font kept here by its hash, checked; null when it isn't (or isn't whole). */
export async function readOwnFace(sha256: string, env: NodeJS.ProcessEnv = process.env): Promise<Uint8Array | null> {
  if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
  const buf = await readFile(path.join(fontCacheDir(env), sha256)).catch(() => null);
  if (!buf) return null;
  const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  return sha256Hex(bytes) === sha256 ? bytes : null;
}

/** `.aldus/fonts.json`: the author's own fonts Aldus gave this book's builds, by family, so the next build finds them here. */
const BOOK_FONTS_PATH = [".aldus", "fonts.json"];

export type BookFontsRecord = { fromAldus: Record<string, string[]> };

export async function readBookFonts(bookDir: string): Promise<BookFontsRecord> {
  try {
    const raw = JSON.parse(await readFile(path.join(bookDir, ...BOOK_FONTS_PATH), "utf8")) as { fromAldus?: unknown };
    const fromAldus: Record<string, string[]> = {};
    if (raw.fromAldus && typeof raw.fromAldus === "object" && !Array.isArray(raw.fromAldus)) {
      for (const [family, hashes] of Object.entries(raw.fromAldus as Record<string, unknown>)) {
        if (Array.isArray(hashes)) fromAldus[family] = hashes.filter((hash): hash is string => typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash));
      }
    }
    return { fromAldus };
  } catch {
    return { fromAldus: {} };
  }
}

/** Keeps the record beside the lock. Never a reason to fail a build. */
export async function writeBookFonts(bookDir: string, record: BookFontsRecord): Promise<void> {
  const target = path.join(bookDir, ...BOOK_FONTS_PATH);
  const partial = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await mkdir(path.dirname(target), { recursive: true });
    const sorted = Object.fromEntries(Object.entries(record.fromAldus).sort(([a], [b]) => a.localeCompare(b)).map(([family, hashes]) => [family, [...new Set(hashes)].sort()]));
    await writeFile(partial, `${JSON.stringify({ fromAldus: sorted }, null, 2)}\n`);
    await rename(partial, target);
  } catch {
    await rm(partial, { force: true }).catch(() => undefined);
  }
}

const sfntTag = (view: DataView, at: number) => String.fromCharCode(view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3));

/**
 * The family names of every face in a font file (OpenType, TrueType or a collection): its
 * typographic family (name ID 16) and its legacy one (ID 1), the name the layout engine knows
 * it by. Empty for a file whose names can't be read here (WOFF, WOFF2, a damaged file).
 */
export function fontFamiliesOf(data: Uint8Array): string[] {
  const families = new Set<string>();
  try {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (view.byteLength < 12) return [];
    let offsets: number[] = [];
    if (sfntTag(view, 0) === "ttcf") {
      const count = view.getUint32(8);
      if (count > 0 && count <= 256 && 12 + count * 4 <= view.byteLength) offsets = Array.from({ length: count }, (_, at) => view.getUint32(12 + at * 4));
    } else if ([0x00010000, 0x4f54544f, 0x74727565].includes(view.getUint32(0))) {
      offsets = [0];
    }
    for (const offset of offsets) {
      if (offset + 12 > view.byteLength) continue;
      const tables = view.getUint16(offset + 4);
      let name = -1;
      let length = 0;
      for (let at = 0; at < tables && offset + 12 + at * 16 + 16 <= view.byteLength; at += 1) {
        const entry = offset + 12 + at * 16;
        if (sfntTag(view, entry) === "name") {
          name = view.getUint32(entry + 8);
          length = view.getUint32(entry + 12);
          break;
        }
      }
      if (name < 0 || name + 6 > view.byteLength) continue;
      const count = view.getUint16(name + 2);
      const storage = name + view.getUint16(name + 4);
      const end = Math.min(view.byteLength, name + length);
      for (let at = 0; at < count; at += 1) {
        const record = name + 6 + at * 12;
        if (record + 12 > end) break;
        const platform = view.getUint16(record);
        const encoding = view.getUint16(record + 2);
        const id = view.getUint16(record + 6);
        const size = view.getUint16(record + 8);
        const start = storage + view.getUint16(record + 10);
        if ((id !== 1 && id !== 16) || size === 0 || start + size > view.byteLength) continue;
        if (platform === 3 && encoding !== 1 && encoding !== 10) continue;
        if (platform === 1 && encoding !== 0) continue;
        if (platform !== 0 && platform !== 1 && platform !== 3) continue;
        let text = "";
        if (platform === 1) for (let i = 0; i < size; i += 1) text += String.fromCharCode(view.getUint8(start + i));
        else for (let i = 0; i + 1 < size; i += 2) text += String.fromCharCode(view.getUint16(start + i));
        text = text.replace(/\0+$/, "").trim();
        if (text) families.add(text);
      }
    }
  } catch {
    return [];
  }
  return [...families].sort();
}

async function readKeptFace(face: LibraryFace, env: NodeJS.ProcessEnv): Promise<Uint8Array | null> {
  const buf = await readFile(libraryFontPath(face.sha256, env)).catch(() => null);
  if (!buf) return null;
  const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  return sha256Hex(bytes) === face.sha256 ? bytes : null;
}

/** Keeps a fetched face for the next build (a library face for the runner too). Never a reason to fail a build. */
async function keepFace(face: LibraryFace, bytes: Uint8Array, env: NodeJS.ProcessEnv, own = false): Promise<void> {
  const target = own ? path.join(fontCacheDir(env), face.sha256) : libraryFontPath(face.sha256, env);
  const partial = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(partial, bytes);
    await rename(partial, target);
  } catch {
    await rm(partial, { force: true }).catch(() => undefined);
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Why a fetch failed, in a few plain words. */
function whyNot(error: unknown, url: string): string {
  const host = hostOf(url);
  if (error instanceof FetchRefused) return error.message;
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError" || name === "AbortError") return `${host} took too long to answer`;
  return `this computer could not reach ${host}`;
}

class FetchRefused extends Error {}

/** No font file is larger than this, and no foundry's zip of them: a larger answer is refused, never read into memory whole. */
const MAX_FONT_FILE_BYTES = 80 * 1024 * 1024;
const MAX_FONT_DOWNLOAD_BYTES = 250 * 1024 * 1024;

async function fetchBytes(url: string, fetchImpl: typeof fetch, timeoutMs: number): Promise<Uint8Array> {
  const response = await fetchImpl(url, { headers: { "user-agent": CLI_USER_AGENT }, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    await response.arrayBuffer().catch(() => undefined);
    throw new FetchRefused(`${new URL(url).host} answered ${response.status}`);
  }
  if (Number(response.headers.get("content-length") ?? 0) > MAX_FONT_DOWNLOAD_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new FetchRefused(`${new URL(url).host} sent a file too large to be a font`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * The files of a zip named in `wanted`, by their path in it. Reads the zip's own list of files
 * (stored or deflated entries; these zips are small, so no 64-bit sizes).
 */
export function unzipFiles(zip: Uint8Array, wanted: ReadonlySet<string>): Map<string, Uint8Array> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const found = new Map<string, Uint8Array>();
  let end = -1;
  for (let at = zip.byteLength - 22; at >= Math.max(0, zip.byteLength - 22 - 65_535); at -= 1) {
    if (view.getUint32(at, true) === 0x06054b50) {
      end = at;
      break;
    }
  }
  if (end < 0) throw new Error("not a zip");

  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  const decoder = new TextDecoder();

  for (let entry = 0; entry < count && at + 46 <= zip.byteLength; entry += 1) {
    if (view.getUint32(at, true) !== 0x02014b50) break;
    const method = view.getUint16(at + 10, true);
    const packed = view.getUint32(at + 20, true);
    const nameLength = view.getUint16(at + 28, true);
    const local = view.getUint32(at + 42, true);
    const name = decoder.decode(zip.subarray(at + 46, at + 46 + nameLength));

    if (wanted.has(name) && local + 30 <= zip.byteLength && view.getUint32(local, true) === 0x04034b50) {
      const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      const data = zip.subarray(start, start + packed);
      if (method === 0) found.set(name, data);
      else if (method === 8) found.set(name, new Uint8Array(inflateRawSync(data, { maxOutputLength: MAX_FONT_FILE_BYTES })));
    }
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  return found;
}

/** Runs `work` over `items`, a few at a time. */
async function eachOf<T>(items: readonly T[], atOnce: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(atOnce, items.length) }, async () => {
      while (next < items.length) await work(items[next++]!);
    }),
  );
}

/**
 * The faces of `families`, every face of each as Aldus's own layout takes them: from this
 * computer when it has them; otherwise from Aldus when someone is signed in (its library's
 * faces and the author's own fonts), then from the library's public places; each checked
 * against its SHA-256. A family this tool's copy of the library doesn't list can only come
 * from Aldus; without a sign-in it is left to the caller.
 */
export async function loadLibraryFonts(
  families: readonly string[],
  options: {
    env?: NodeJS.ProcessEnv;
    fetch?: typeof fetch;
    library?: TypeLibrary;
    /** Asks Aldus, when someone is signed in; null or unset when nobody is. */
    aldus?: AskAldusForFonts | null;
    /** The hashes of the font files the build already has (the book folder's, the font cache's): never fetched again. */
    have?: ReadonlySet<string>;
  } = {},
): Promise<LibraryFontsResult> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const library = options.library ?? ALDUS_TYPE_LIBRARY;
  const result: LibraryFontsResult = { fonts: [], fetched: [], fromAldus: [], had: new Set(), unavailable: new Map(), own: [] };
  const wanted = new Map<string, LibraryFace>();
  // The families this tool's copy of the library doesn't list, by lower-case name: an author's own fonts, if anything.
  const others = new Map<string, string>();

  for (const family of families) {
    const faces = libraryFacesOf(family, library);
    for (const face of faces ?? []) wanted.set(face.sha256, face);
    if (!faces && family.trim()) others.set(family.trim().toLowerCase(), family.trim());
  }
  if (wanted.size === 0 && (others.size === 0 || !options.aldus)) return result;

  const fetchedFamilies = new Set<string>();
  const aldusFamilies = new Set<string>();
  const hadFamilies = result.had;
  const cannot = (face: Pick<LibraryFace, "family">, why: StandInWhy, detail?: string) => {
    const key = face.family.toLowerCase();
    // A file that could not be fetched says more than one that only needs a sign-in.
    if (!result.unavailable.has(key) || why === "download") result.unavailable.set(key, { family: face.family, why, partial: false, ...(detail ? { detail } : {}) });
  };
  const got = async (face: LibraryFace, bytes: Uint8Array, from: "here" | "aldus" | "public", own = false) => {
    result.fonts.push({ sha256: face.sha256, bytes });
    hadFamilies.add(face.family.toLowerCase());
    if (from !== "here") {
      fetchedFamilies.add(face.family);
      if (from === "aldus") aldusFamilies.add(face.family);
      await keepFace(face, bytes, env, own);
    }
  };

  const missing = new Map<string, LibraryFace>();
  await eachOf([...wanted.values()], FETCHES_AT_ONCE, async (face) => {
    if (options.have?.has(face.sha256)) {
      hadFamilies.add(face.family.toLowerCase());
      return;
    }
    const kept = await readKeptFace(face, env);
    if (kept) await got(face, kept, "here");
    else missing.set(face.sha256, face);
  });

  // A place that can't be reached is asked once, not once a file: an offline build says so quickly.
  const unreachable = new Map<string, string>();
  const reach = async (url: string, timeoutMs: number): Promise<Uint8Array> => {
    const host = hostOf(url);
    const known = unreachable.get(host);
    if (known) throw new FetchRefused(known);
    try {
      return await fetchBytes(url, fetchImpl, timeoutMs);
    } catch (error) {
      if (!(error instanceof FetchRefused)) unreachable.set(host, whyNot(error, url));
      throw error;
    }
  };

  // Aldus first: every family not held whole, in one question (a few for a great many families).
  let signedIn = Boolean(options.aldus);
  let notAsked: string | null = null;
  const notSent = new Map<string, string>();
  const toAsk = [...new Map([...[...missing.values()].map((face) => face.family), ...others.values()].map((name) => [name.toLowerCase(), name])).values()];

  if (options.aldus && toAsk.length > 0) {
    const answered = new Map<string, AldusFace>();
    const asked = new Set(toAsk.map((name) => name.toLowerCase()));

    for (let at = 0; at < toAsk.length && signedIn && !notAsked; at += FAMILIES_A_QUESTION) {
      const answer = await options.aldus(toAsk.slice(at, at + FAMILIES_A_QUESTION)).catch((): AldusFontsAnswer => ({ faces: null, why: "failed", detail: "Aldus could not be asked" }));
      if (!answer.faces) {
        if (answer.why === "signed_out") signedIn = false;
        else notAsked = answer.detail;
        break;
      }
      for (const face of answer.faces) {
        const fits = face && typeof face.family === "string" && typeof face.url === "string" && /^https?:\/\//.test(face.url) && /^[0-9a-f]{64}$/.test(String(face.sha256));
        // Only what was asked for and isn't here: a file the library pins, or another face of a family named (the author's own),
        // never an own file of one of the library's families: the library's faces set those, as in Aldus's own layout.
        const here = wanted.has(face.sha256) && !missing.has(face.sha256);
        const ownOfLibrary = !missing.has(face.sha256) && Boolean(libraryFacesOf(face.family, library));
        if (fits && !here && !ownOfLibrary && (missing.has(face.sha256) || asked.has(face.family.trim().toLowerCase())) && !answered.has(face.sha256)) answered.set(face.sha256, face);
      }
    }

    await eachOf([...answered.values()], FETCHES_AT_ONCE, async (item) => {
      const pinned = missing.get(item.sha256);
      const face: LibraryFace = pinned ?? { family: item.family.trim(), sha256: item.sha256, bytes: item.bytes ?? 0, source: null };

      if (!pinned && options.have?.has(item.sha256)) {
        hadFamilies.add(face.family.toLowerCase());
        return;
      }
      const own = !pinned && item.own === true;
      // An own font another build here was given: read from where it was kept, not fetched again.
      const kept = own ? await readOwnFace(item.sha256, env) : null;
      if (kept) {
        await got(face, kept, "here");
        result.own.push({ family: face.family, sha256: face.sha256 });
        return;
      }
      try {
        const bytes = await reach(item.url, FILE_TIMEOUT_MS);
        if (sha256Hex(bytes) !== item.sha256) throw new FetchRefused("a file arrived damaged");
        await got(face, bytes, "aldus", own);
        if (own) result.own.push({ family: face.family, sha256: face.sha256 });
        missing.delete(item.sha256);
      } catch (error) {
        // A library face may still come from its public place; an author's own font has no other.
        if (pinned) notSent.set(item.sha256, whyNot(error, item.url));
        else cannot(face, "download", whyNot(error, item.url));
      }
    });

    for (const [key, name] of others) {
      if (hadFamilies.has(key) || result.unavailable.has(key)) continue;
      if (notAsked) result.unavailable.set(key, { family: name, why: "unknown", partial: false, detail: notAsked });
      else if (signedIn) result.unavailable.set(key, { family: name, why: "not_in_aldus", partial: false });
    }
  }

  // What Aldus did not give: from its public place, when it has one.
  const open = [...missing.values()].filter((face) => face.source);
  for (const face of missing.values()) {
    if (face.source) continue;
    if (!signedIn) cannot(face, "sign_in");
    else cannot(face, "download", notAsked ?? notSent.get(face.sha256) ?? "Aldus did not send its files");
  }

  const single = open.filter((face) => !face.source!.includes("#"));
  const zipped = new Map<string, LibraryFace[]>();
  for (const face of open.filter((item) => item.source!.includes("#"))) {
    const url = face.source!.slice(0, face.source!.indexOf("#"));
    zipped.set(url, [...(zipped.get(url) ?? []), face]);
  }

  await eachOf(single, FETCHES_AT_ONCE, async (face) => {
    try {
      const bytes = await reach(face.source!, FILE_TIMEOUT_MS);
      if (sha256Hex(bytes) !== face.sha256) throw new FetchRefused("a file arrived damaged");
      await got(face, bytes, "public");
    } catch (error) {
      cannot(face, "download", whyNot(error, face.source!));
    }
  });

  for (const [url, faces] of zipped) {
    try {
      const zip = await reach(url, ZIP_TIMEOUT_MS);
      if (sha256Hex(zip) !== library.zips[url]) throw new FetchRefused("a file arrived damaged");
      // Every face the library takes from this zip is kept now, so it is fetched once.
      const all = library.faces.filter(([, , , source]) => source.startsWith(`${url}#`)).map(
        ([family, sha256, bytes, source]): LibraryFace => ({ family, sha256, bytes, source }),
      );
      const files = unzipFiles(zip, new Set(all.map((face) => face.source!.slice(url.length + 1))));
      for (const face of all) {
        const bytes = files.get(face.source!.slice(url.length + 1));
        const asked = missing.has(face.sha256);
        if (!bytes || sha256Hex(bytes) !== face.sha256) {
          if (asked) cannot(face, "download", "a file arrived damaged");
        } else if (asked) await got(face, bytes, "public");
        else if (!wanted.has(face.sha256)) await keepFace(face, bytes, env);
      }
    } catch (error) {
      for (const face of faces) cannot(face, "download", whyNot(error, url));
    }
  }

  for (const [key, item] of result.unavailable) item.partial = hadFamilies.has(key);
  // Always in one order, whichever file arrived first, so the same build draws the same pages.
  result.fonts.sort((a, b) => (a.sha256 < b.sha256 ? -1 : a.sha256 > b.sha256 ? 1 : 0));
  result.fetched = [...fetchedFamilies].sort();
  result.fromAldus = [...aldusFamilies].sort();
  return result;
}

const quoted = (names: readonly string[]): string => {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
};

/**
 * One plain note for every family the pages could not be drawn in here; null when there is none.
 * Said once in the build's answer, so a stand-in face is never taken for the design's own.
 */
export function standInNote(standIns: readonly StandIn[]): string | null {
  if (standIns.length === 0) return null;

  const of = (why: StandInWhy) => standIns.filter((item) => item.why === why);
  const names = (items: readonly StandIn[]) => quoted(items.map((item) => item.family));
  const its = (items: readonly StandIn[]) => (items.length === 1 ? "its" : "their");
  const it = (items: readonly StandIn[]) => (items.length === 1 ? "it" : "them");
  const details = (items: readonly StandIn[]) => [...new Set(items.map((item) => item.detail).filter(Boolean))].join("; ");
  const ownFiles = "put its files in this folder's fonts/ (or name their folder with --font-dir)";
  const parts: string[] = [];
  const download = of("download");
  const signIn = of("sign_in");
  const mismatch = of("mismatch");
  const unknown = of("unknown").filter((item) => !item.detail);
  const unasked = of("unknown").filter((item) => item.detail);
  const notInAldus = of("not_in_aldus");

  if (download.length > 0) {
    const detail = details(download);
    parts.push(
      `These pages use a stand-in for ${names(download)}: ${its(download)} font files could not be fetched${detail ? ` (${detail})` : ""}. ${!detail || detail.includes("could not reach") ? "Build again when this computer is online." : "Build again in a little while."}`,
    );
  }
  if (signIn.length > 0) {
    parts.push(
      `Sign in (\`aldus login\`) to draw ${names(signIn)}: Aldus has ${it(signIn)}, and this preview uses ${signIn.length === 1 ? "a stand-in" : "stand-ins"}.`,
    );
  }
  if (download.length + signIn.length > 0) {
    parts.push("The pages Aldus lays out are drawn in the real typeface; only this preview is not.");
  }
  if (mismatch.length > 0) {
    parts.push(
      `These pages use a stand-in for ${names(mismatch)}: ${its(mismatch)} font files are here, but the layout finds no family of that name in them. Aldus's own layout will find the same: check the name.`,
    );
  }
  if (unknown.length > 0) {
    parts.push(
      `These pages use a stand-in for ${names(unknown)}: ${unknown.length === 1 ? "it is" : "they are"} not in Aldus's type library, and this folder has no font file for ${it(unknown)}. Check the name; for a font of your own, ${ownFiles}, or sign in (\`aldus login\`) if you added it in Aldus.`,
    );
  }
  if (unasked.length > 0) {
    parts.push(
      `These pages use a stand-in for ${names(unasked)}: ${unasked.length === 1 ? "it is" : "they are"} not in Aldus's type library, this folder has no font file for ${it(unasked)}, and Aldus could not be asked for your own fonts (${details(unasked)}). Check the name, or build again in a little while; for a font of your own, you can also ${ownFiles}.`,
    );
  }
  if (notInAldus.length > 0) {
    parts.push(
      `These pages use a stand-in for ${names(notInAldus)}: Aldus doesn't have ${it(notInAldus)} (not in its type library, not among your fonts), and this folder has no font file for ${it(notInAldus)}. Check the name; for a font of your own, add it in Aldus (Settings → Fonts) or ${ownFiles}.`,
    );
  }
  return parts.join(" ");
}

/** A diagnostic of the layout engine, as far as this file reads one. */
type FontIssue = { severity: "error" | "warning" | "info"; code: string; page?: number | null; node?: string | null; message: string };

const NO_FONT = /^(?:lettering: )?no font found for (.+)$/;
const UNKNOWN_FAMILY = /^unknown font family: (.+)$/;
const FALLBACK = /^"(.+)" is used but no style names it(?: \(a fallback for missing glyphs\?\))?(?: on pages? (.+))?$/;

/** The families the engine said it has no font for, in lower case. */
export function familiesNotFound(diagnostics: readonly FontIssue[]): string[] {
  const found = new Set<string>();
  for (const issue of diagnostics) {
    const none = NO_FONT.exec(issue.message);
    const unknown = UNKNOWN_FAMILY.exec(issue.message);
    for (const name of none ? none[1]!.split(",") : unknown ? [unknown[1]!] : []) {
      if (name.trim()) found.add(name.trim().toLowerCase());
    }
  }
  return [...found];
}

/**
 * The engine's notes about typefaces, in plain words. Its three lines for one missing family
 * ("no font found for…", "unknown font family…" twice) become one line a family, and "X is
 * used but no style names it" says what it means: the stand-in for a family that isn't here,
 * or, when every family is here, a face drawn for characters the design's own faces lack.
 */
export function plainFontIssues<T extends FontIssue>(diagnostics: readonly T[], standIns: readonly StandIn[]): T[] {
  const out: T[] = [];
  const missing = quoted(standIns.map((item) => item.family));

  for (const item of standIns) {
    out.push({
      // A name no font answers to is for the design to put right; the rest is only this preview's.
      severity: item.why === "unknown" || item.why === "mismatch" || item.why === "not_in_aldus" ? "error" : "warning",
      code: "missing-font",
      page: null,
      node: null,
      message: `No font for ${item.family} here: its text is drawn in a stand-in.`,
    } as T);
  }

  for (const issue of diagnostics) {
    if (NO_FONT.test(issue.message) || UNKNOWN_FAMILY.test(issue.message)) continue;
    const fallback = issue.code === "fallback-font" ? FALLBACK.exec(issue.message) : null;
    if (!fallback) {
      out.push(issue);
      continue;
    }
    const where = fallback[2] ? ` on ${/[,-]/.test(fallback[2]) ? "pages" : "page"} ${fallback[2]}` : "";
    out.push({
      ...issue,
      message: missing
        ? `${fallback[1]} is drawn${where} as the stand-in for ${missing}, which could not be loaded here.`
        : `Some characters${where} are drawn in ${fallback[1]}, a typeface the design doesn't name: the design's own typefaces don't have them.`,
    });
  }
  return out;
}
