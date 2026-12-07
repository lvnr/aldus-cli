import { readdirSync, existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { runCli } from "./commands.js";
import {
  CannotApplyError,
  chaptersDesignMessage,
  type Edit,
  NO_DESIGN_MESSAGE,
  pagesOfDesign,
  parseTrim,
  readBookFacts,
  readPageDesign,
  replayEdits,
} from "./design.js";
import { sha256Hex } from "./lock.js";
import { runnerFilesDir } from "./file-cache.js";
import { CLI_USER_AGENT } from "./version.js";
import { buildLocalPages, fontCacheDir, MATENADAR_WASM_SHORT_REV } from "./wasm.js";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The layout engine, where this computer has it: `ALDUS_TEST_WASM`, the tool's own cache, or a platform checkout beside this one. */
const WASM = [
  process.env.ALDUS_TEST_WASM ?? "",
  path.join(os.homedir(), ".aldus", "cache", "wasm", MATENADAR_WASM_SHORT_REV, "matenadar.wasm"),
  path.join(PKG_ROOT, "..", "platform", "public", "matenadar", MATENADAR_WASM_SHORT_REV, "matenadar.wasm"),
].find((candidate) => candidate && existsSync(candidate));

/** A real open font no type library of this tool lists (Courier Prime), where this computer has it: `ALDUS_TEST_FONT_DIR`, or a platform checkout beside this one. */
const FONT_DIR = [process.env.ALDUS_TEST_FONT_DIR ?? "", path.join(PKG_ROOT, "..", "platform", "public", "social", "fonts")].find(
  (dir) => dir && existsSync(path.join(dir, "CourierPrime-Regular.ttf")) && existsSync(path.join(dir, "CourierPrime-Bold.ttf")),
);

/** Real books built page by page, where this computer has them (`ALDUS_TEST_BOOKS` names another folder). */
// A folder of real pulled books to try (each `<book>/design/interior.json`), when one is given: none is assumed.
const BOOKS = process.env.ALDUS_TEST_BOOKS ?? "";
const REAL_BOOKS = BOOKS && existsSync(BOOKS) ? readdirSync(BOOKS).filter((name) => existsSync(path.join(BOOKS, name, "design", "interior.json"))) : [];

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

/** A book folder as `aldus pull` leaves it: the design, and the book's settings beside the lock. */
async function bookFolder(design: unknown | { copy: string }, settings?: unknown): Promise<{ dir: string; env: NodeJS.ProcessEnv }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "aldus-design-"));
  const home = await mkdtemp(path.join(os.tmpdir(), "aldus-design-home-"));
  tempDirs.push(dir, home);
  await mkdir(path.join(dir, "design"), { recursive: true });
  if (design && typeof design === "object" && "copy" in design) await copyFile(String(design.copy), path.join(dir, "design", "interior.json"));
  else if (design !== undefined) await writeFile(path.join(dir, "design", "interior.json"), JSON.stringify(design));
  if (settings !== undefined) {
    await mkdir(path.join(dir, ".aldus"), { recursive: true });
    await writeFile(path.join(dir, ".aldus", "settings.json"), JSON.stringify(settings));
  }
  return { dir, env: { ALDUS_HOME: home, ...(WASM ? { ALDUS_MATENADAR_WASM: WASM } : {}) } };
}

const SETTINGS = {
  bookId: "book_1",
  title: "Rumbly Trucks and Rocket Ships",
  settings: {
    "setting:trim": { value: "8.5x11", hash: "a", version: 1 },
    "setting:pen_name": { value: "Snuggle & Scribble", hash: "b", version: 1 },
    "setting:language": { value: "en-US", hash: "c", version: 1 },
  },
};

const page = (id: string, fill = "#ff0000") => ({
  type: "page",
  id,
  master: "page",
  elements: [{ type: "rect", id: `${id}-box`, x: 40, y: 30, w: 100, h: 100, fill }],
});

/** A design as an assistant keeps one built page by page: settings, and every page as its first kept edit. */
const pageBuilt = (extra: Record<string, unknown> = {}, edits: Edit[] = []) => ({
  preset: "coloring",
  schema_version: "1",
  status: "draft",
  decision: null,
  design: { masters: { page: {}, wide: { width: 792, height: 612 } } },
  edits: [{ op: "set", at: "", path: "/content", value: [page("p1"), page("p2"), page("p3")] }, ...edits],
  ...extra,
});

async function cli(argv: string[], cwd: string, env: NodeJS.ProcessEnv, fetchImpl?: typeof fetch) {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, { cwd, env, fetch: fetchImpl, stdout: (chunk) => (stdout += chunk), stderr: (chunk) => (stderr += chunk) });
  return { code, stdout, stderr };
}

/** A whole document set in Figtree, a face of Aldus's type library that this folder has no file of. */
const inFigtree = () => ({
  matenadar: "1",
  meta: { title: "Shapes", lang: "en-US" },
  design: {
    fonts: { text: ["Figtree"] },
    base: { font: "text", size: 14 },
    styles: { body: {}, h1: { font: "text", size: 30, weight: 700 } },
    masters: { page: { width: 612, height: 792, margins: { top: 54, bottom: 54, inside: 54, outside: 54 }, style: "body" } },
  },
  content: [
    { type: "page", id: "p1", master: "page", elements: [{ type: "text", id: "t1", x: 54, y: 54, w: 400, h: 100, text: "Trace the moon", style: "h1" }] },
    { type: "section", id: "s1", master: "page", flow: [{ type: "p", id: "a", text: "Hello shapes and moons." }] },
  ],
});

describe("a design that holds its pages", () => {
  it("is known by its first kept edit, and by nothing else", () => {
    const pages = [page("p1")];
    expect(pagesOfDesign({ edits: [{ op: "set", at: "", path: "/content", value: pages }] })).toBe(pages);
    expect(pagesOfDesign({ edits: [{ op: "set", path: "/content", value: pages }] })).toBe(pages);

    expect(pagesOfDesign({ edits: [{ op: "set", at: "", path: "/content", value: [] }] })).toBeNull();
    expect(pagesOfDesign({ edits: [{ op: "set", at: "", path: "/content", value: pages, id: "p1" }] })).toBeNull();
    expect(pagesOfDesign({ edits: [{ op: "set", at: "/design", path: "/content", value: pages }] })).toBeNull();
    expect(pagesOfDesign({ edits: [{ op: "unset", at: "", path: "/content" }] })).toBeNull();
    expect(pagesOfDesign({ edits: [{ op: "set", at: "", path: "/design/base", value: pages }] })).toBeNull();
    expect(pagesOfDesign({ template: "prose", edits: [{ op: "set", at: "", path: "/content", value: pages }] })).toBeNull();
    expect(pagesOfDesign({ design: [], edits: [{ op: "set", at: "", path: "/content", value: pages }] })).toBeNull();
    expect(pagesOfDesign({ edits: [{ op: "set", id: "x", path: "/text", value: "hi" }, { op: "set", at: "", path: "/content", value: pages }] })).toBeNull();
    expect(pagesOfDesign({ preset: "prose", design: { masters: {} }, edits: [] })).toBeNull();
    expect(pagesOfDesign(null)).toBeNull();
  });

  it("becomes a whole document with the book's title, author, language, trim and margins", () => {
    const facts = { title: "Happy Cats", author: "Snuggle & Scribble", lang: "en-US", widthPt: 612, heightPt: 792, margins: { top: 57.6, bottom: 46.8, inside: 36, outside: 25.2 } };
    const later = [{ op: "set", id: "p1-box", path: "/fill", value: "#00ff00" }];
    const masters = { page: {}, wide: { width: 792, height: 612 }, tall: { extends: "page" }, strip: { width: 612, grow: true } };
    const read = readPageDesign(pageBuilt({ edit_batches: [[1, 1]], design: { masters } }, later), facts);

    if (read.kind !== "pages") throw new Error("expected a design that holds its pages");
    expect(read.document).toEqual({
      matenadar: "1",
      meta: { title: "Happy Cats", author: "Snuggle & Scribble", lang: "en-US" },
      design: {
        masters: {
          // A master that names no size takes the book's trim and, having none, its margins.
          page: { width: 612, height: 792, margins: { top: 57.6, bottom: 46.8, inside: 36, outside: 25.2 } },
          // One with a size of its own, built on another, or that grows with what it holds, is left as it is.
          wide: { width: 792, height: 612 },
          tall: { extends: "page" },
          strip: { width: 612, grow: true },
        },
      },
      content: [page("p1"), page("p2"), page("p3")],
    });
    // The edits after the one that holds the pages are replayed, their batches moved with them.
    expect(read.edits).toEqual(later);
    expect(read.batches).toEqual([[0, 1]]);
    expect(read.unsizedMasters).toEqual([]);

    // The design's own words win over the book's; its own margins too.
    const own = readPageDesign({ ...pageBuilt(), matenadar: "2", meta: { title: "Its own title" }, design: { masters: { page: { margins: { top: 10, bottom: 10, inside: 10, outside: 10 } } } } }, facts);
    expect(own.kind === "pages" && own.document).toMatchObject({
      matenadar: "2",
      meta: { title: "Its own title", author: "Snuggle & Scribble" },
      design: { masters: { page: { width: 612, height: 792, margins: { top: 10, bottom: 10, inside: 10, outside: 10 } } } },
    });

    // Without the book's trim, the masters that need it are named.
    const unsized = readPageDesign(pageBuilt(), {});
    expect(unsized.kind === "pages" && unsized.unsizedMasters).toEqual(["page"]);
    expect(unsized.kind === "pages" && unsized.document.meta).toEqual({ title: "" });
  });

  it("is told from a whole document and from a design set with the chapters", () => {
    const whole = readPageDesign({ matenadar: "1", meta: { title: "T" }, design: { masters: {} }, content: [page("p1")], status: "final", decision: "kept", edits: [{ op: "set", id: "p1-box", path: "/fill", value: "#000" }], edit_batches: [[0, 1]] });
    expect(whole).toEqual({
      kind: "whole",
      document: { matenadar: "1", meta: { title: "T" }, design: { masters: {} }, content: [page("p1")] },
      edits: [{ op: "set", id: "p1-box", path: "/fill", value: "#000" }],
      batches: [[0, 1]],
      unsizedMasters: [],
    });

    expect(readPageDesign({ preset: "prose", compose: { contents: true }, design: { masters: { body: {} } }, edits: [] })).toEqual({ kind: "chapters" });
    expect(readPageDesign({ preset: "prose", edits: [{ op: "set", id: "h1", path: "/text", value: "Hi" }] })).toEqual({ kind: "chapters" });
    expect(readPageDesign("not a design")).toEqual({ kind: "chapters" });
  });

  it("reads the book's facts from the settings a pull brings", async () => {
    const { dir } = await bookFolder(undefined, SETTINGS);
    expect(await readBookFacts(dir)).toEqual({
      hasSettings: true,
      trim: "8.5x11",
      title: "Rumbly Trucks and Rocket Ships",
      author: "Snuggle & Scribble",
      lang: "en-US",
      widthPt: 612,
      heightPt: 792,
      // Gutter 0.5 in, outer 0.35 in, top 0.8 in, bottom 0.65 in.
      margins: { top: 57.6, bottom: 46.8, inside: 36, outside: 25.2 },
    });
    expect(await readBookFacts(dir, "6x9")).toMatchObject({ trim: "8.5x11", widthPt: 432, heightPt: 648 });

    const bare = await bookFolder(undefined);
    expect(await readBookFacts(bare.dir)).toMatchObject({ hasSettings: false, trim: null });
    expect((await readBookFacts(bare.dir)).widthPt).toBeUndefined();

    expect(parseTrim("8.5x11")).toEqual({ widthIn: 8.5, heightIn: 11 });
    expect(parseTrim(" 6 × 9 ")).toEqual({ widthIn: 6, heightIn: 9 });
    expect(parseTrim("letter")).toBeNull();
    expect(parseTrim("0x9")).toBeNull();
  });

  it("replays kept edits whole, and leaves out only the batch the engine refuses", () => {
    const edits: Edit[] = Array.from({ length: 9 }, (_, n) => ({ op: "set", id: `n${n}`, path: "/text", value: String(n) }));
    const taken: number[][] = [];
    const apply = (refuse: (ops: Edit[]) => boolean) => (ops: Edit[]) => {
      if (refuse(ops)) throw new Error("refused");
      taken.push(ops.map((op) => Number(op.value)));
    };

    expect(replayEdits(apply(() => false), edits)).toBe(0);
    expect(taken).toEqual([[0, 1, 2, 3, 4, 5, 6, 7, 8]]);

    // Edits 3 and 4 were kept together and one of them no longer fits: both are left out, every other is applied, in order.
    taken.length = 0;
    expect(replayEdits(apply((ops) => ops.some((op) => op.value === "4")), edits, [[3, 2]])).toBe(2);
    expect(taken.flat()).toEqual([0, 1, 2, 5, 6, 7, 8]);

    taken.length = 0;
    expect(replayEdits(apply(() => true), edits)).toBe(9);
    expect(taken).toEqual([]);
    expect(replayEdits(apply(() => false), [])).toBe(0);

    expect(() =>
      replayEdits(() => {
        throw new CannotApplyError("unknown method");
      }, edits),
    ).toThrow(CannotApplyError);
  });
});

describe("aldus pages build", () => {
  it("says what is true of a book written in chapters, and of a book with no design", async () => {
    const chapters = await bookFolder({ preset: "prose", compose: { contents: true }, design: { masters: { body: {} } }, edits: [] }, SETTINGS);
    const refused = await cli(["pages", "build", "--json"], chapters.dir, chapters.env);
    expect(refused.code).toBe(1);
    const message = String(JSON.parse(refused.stdout).error);
    expect(message).toBe(chaptersDesignMessage("design/interior.json"));
    expect(message).toContain("The pages of a book written in chapters are laid out by Aldus from its chapters");
    expect(message).toContain("`aldus push`");
    expect(message).toContain("lay_out_pages, or the Pages room");
    expect(message).toContain("With `aldus runner` running, Aldus may do that layout on this computer.");
    expect(message).toContain('first kept edit sets every page (`{ "op": "set", "path": "/content", "value": [ …pages… ] }`)');
    // Nothing that tells the assistant to rebuild Aldus's layout here, or that only a whole document builds.
    expect(message).not.toMatch(/not laid out here|A whole page design \(a Matenadar document\) builds here\.$/);

    const none = await bookFolder(undefined, SETTINGS);
    const missing = await cli(["pages", "build"], none.dir, none.env);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain(NO_DESIGN_MESSAGE);
    expect(NO_DESIGN_MESSAGE).toContain("write design/interior.json yourself");
    expect(NO_DESIGN_MESSAGE).toContain("Aldus does not need to lay anything out first");
    expect(NO_DESIGN_MESSAGE).not.toContain("Lay its pages out in Aldus once");
  });

  it("names the setting that is missing when the pages take the book's trim", async () => {
    const bare = await bookFolder(pageBuilt());
    const noSettings = await cli(["pages", "build"], bare.dir, bare.env);
    expect(noSettings.code).toBe(1);
    expect(noSettings.stderr).toContain('its master "page" names no page size');
    expect(noSettings.stderr).toContain("this folder has no .aldus/settings.json");
    expect(noSettings.stderr).toContain("`setting:trim`");
    expect(noSettings.stderr).toContain("`aldus pages build --trim 8.5x11`");

    const untrimmed = await bookFolder(pageBuilt(), { title: "No trim yet", settings: { "setting:pen_name": { value: "A. Author" } } });
    const noTrim = await cli(["pages", "build"], untrimmed.dir, untrimmed.env);
    expect(noTrim.code).toBe(1);
    expect(noTrim.stderr).toContain("the book's settings here (.aldus/settings.json) have no `setting:trim`");

    const bad = await cli(["pages", "build", "--trim", "letter"], bare.dir, bare.env);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("Invalid --trim value: letter");
  });

  it.skipIf(!WASM)("builds a design that keeps its pages as its first edit, with the edits kept after it", async () => {
    const edits: Edit[] = [
      { op: "set", id: "p1-box", path: "/fill", value: "#0000ff" },
      // An edit that no longer fits (its page is gone) is left out, never a reason to stop.
      { op: "set", id: "no-such-box", path: "/fill", value: "#00ff00" },
      { op: "set", id: "p3-box", path: "/w", value: 200 },
    ];
    const { dir, env } = await bookFolder(pageBuilt({}, edits), SETTINGS);

    const built = await buildLocalPages(dir, { dpi: 20, pages: [1], env });
    expect(built).toMatchObject({ pageCount: 3, designKind: "pages", appliedEdits: 2, skippedEdits: 1, doc: "design/interior.json", missingFiles: [] });
    expect(built.pages).toHaveLength(1);
    expect(built.pages[0]!.trim).toEqual({ w: 612, h: 792 });
    expect((await readFile(path.join(dir, "build", "preview", "page-001.png"))).subarray(1, 4).toString()).toBe("PNG");

    // The kept edits change the pages: without them the first page is another picture.
    const plain = await bookFolder(pageBuilt(), SETTINGS);
    const before = await buildLocalPages(plain.dir, { dpi: 20, pages: [1], env: plain.env });
    expect(before).toMatchObject({ pageCount: 3, appliedEdits: 0, skippedEdits: 0 });
    expect(before.fingerprints[0]).not.toBe(built.fingerprints[0]);
    expect(before.fingerprints[1]).toBe(built.fingerprints[1]);

    const said = await cli(["pages", "build", "--dpi", "20", "--pages", "2"], dir, env);
    expect(said.code).toBe(0);
    expect(said.stdout).toContain("Laid out 3 pages from design/interior.json");
    expect(said.stdout).toContain("1 edit kept on the design could not be applied here and was left out.");

    // With no settings in the folder, the trim given on the command line is the book's.
    const bare = await bookFolder(pageBuilt());
    const given = await cli(["pages", "build", "--dpi", "20", "--pages", "1", "--trim", "6x9", "--json"], bare.dir, bare.env);
    expect(given.code).toBe(0);
    expect(JSON.parse(given.stdout)).toMatchObject({ pageCount: 3, designKind: "pages", pages: [{ trim: { w: 432, h: 648 } }] });

    // A whole document still builds as it is, its kept edits replayed too.
    const whole = await bookFolder({
      matenadar: "1",
      meta: { title: "Whole" },
      design: { masters: { page: { width: 432, height: 648 } } },
      content: [page("p1"), page("p2")],
      status: "draft",
      edits: [{ op: "set", id: "p2-box", path: "/fill", value: "#123456" }],
    });
    expect(await buildLocalPages(whole.dir, { dpi: 20, pages: [1], env: whole.env })).toMatchObject({ pageCount: 2, designKind: "whole", appliedEdits: 1, skippedEdits: 0 });
  });

  it.skipIf(!WASM || !FONT_DIR)("keeps a ; or ( that follows italic text, as Aldus's own layout does (Matenadar 0.4.1, 7 Dec)", async () => {
    const after = (text: string) => ({
      matenadar: "1",
      meta: { title: "Marks", lang: "en-US" },
      design: {
        fonts: { text: ["Courier Prime"] },
        base: { font: "text", size: 14 },
        styles: { body: {} },
        masters: { page: { width: 432, height: 648, margins: { top: 54, bottom: 54, inside: 54, outside: 54 }, style: "body" } },
      },
      content: [{ type: "page", id: "p1", master: "page", elements: [{ type: "text", id: "t1", x: 54, y: 54, w: 324, h: 200, valign: "top", blocks: [{ type: "p", id: "a", content: [{ text: "Moby-Dick", italic: true }, text] }] }] }],
    });
    const firstPage = async (text: string) => {
      const { dir, env } = await bookFolder(after(text));
      await mkdir(path.join(dir, "fonts"), { recursive: true });
      await copyFile(path.join(FONT_DIR!, "CourierPrime-Regular.ttf"), path.join(dir, "fonts", "CourierPrime-Regular.ttf"));
      const built = await buildLocalPages(dir, { dpi: 20, pages: [1], env });
      // The words are drawn (with no face the page is blank, and every page would look alike).
      expect(built.facesUsed.map((face) => face.family)).toContain("Courier Prime");
      expect(built.pageCount).toBe(1);
      return built.fingerprints[0];
    };

    // Before, the engine read the ";" as the end of the italic run's code and dropped it, so these pages were the same.
    expect(await firstPage("; or, The Whale")).not.toBe(await firstPage(" or, The Whale"));
    // And a "(" there stopped the layout ("expected function, found content").
    expect(await firstPage("(n + 1)/2")).toBeTruthy();
  });

  it.skipIf(!WASM)("never passes a stand-in typeface in silence: it names the family once, in text and in --json, and still lays the pages out", async () => {
    const { dir, env } = await bookFolder(inFigtree());
    const asked: string[] = [];
    const offline: typeof fetch = async (input) => {
      asked.push(String(input));
      throw new TypeError("fetch failed");
    };

    const built = await buildLocalPages(dir, { dpi: 20, env, fetch: offline });
    expect(built.pageCount).toBe(2);
    // Figtree was asked for at its public address, with no sign-in; a place that can't be reached is not asked for every file.
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.length).toBeLessThan(7);
    expect(asked.every((url) => /^https:\/\/raw\.githubusercontent\.com\/erikdkennedy\/figtree\/[0-9a-f]{40}\/fonts\/otf\/Figtree-/.test(url))).toBe(true);
    expect(built.standIns).toEqual([{ family: "Figtree", why: "download", detail: "this computer could not reach raw.githubusercontent.com" }]);
    expect(built.fontNote).toContain("These pages use a stand-in for Figtree: its font files could not be fetched");
    expect(built.fontsFetched).toEqual([]);
    // The engine's own lines about it are gone; one plain line stands for them.
    expect(built.diagnostics.map((issue) => `${issue.severity} ${issue.code}: ${issue.message}`)).toEqual([
      "warning missing-font: No font for Figtree here: its text is drawn in a stand-in.",
    ]);

    const said = await cli(["pages", "build", "--dpi", "20"], dir, env, offline);
    expect(said.code).toBe(0);
    expect(said.stdout).toContain("Laid out 2 pages from design/interior.json");
    expect(said.stdout.split("These pages use a stand-in for Figtree").length - 1).toBe(1);
    expect(said.stdout).toContain("Problems: 0 errors, 1 warning");
    expect(said.stdout).not.toMatch(/no style names it|no font found|aldus login/);

    const json = JSON.parse((await cli(["pages", "build", "--dpi", "20", "--json"], dir, env, offline)).stdout);
    expect(json).toMatchObject({ ok: true, pageCount: 2, fontNote: built.fontNote, standIns: built.standIns });

    // Looking at the pages says it too, for the whole preview and for one page.
    const look = await cli(["look"], dir, env);
    expect(look.stdout).toContain(built.fontNote);
    expect(look.stdout).toContain("[warning] missing-font: No font for Figtree here");
    expect((await cli(["look", "1"], dir, env)).stdout).toContain(built.fontNote);
    expect(JSON.parse((await cli(["look", "--json"], dir, env)).stdout)).toMatchObject({ fontNote: built.fontNote, diagnostics: [{ code: "missing-font" }] });

    // A name no font answers to is said as plainly, and is the design's to put right.
    const odd = await bookFolder({ ...inFigtree(), design: { ...inFigtree().design, fonts: { text: ["Shapes Hand"] } } });
    const unknown = await buildLocalPages(odd.dir, { dpi: 20, env: odd.env, fetch: offline });
    expect(unknown.standIns).toEqual([{ family: "Shapes Hand", why: "unknown" }]);
    expect(unknown.fontNote).toContain("it is not in Aldus's type library, and this folder has no font file for it");
    expect(unknown.diagnostics).toMatchObject([{ severity: "error", code: "missing-font" }]);
  });

  /** The same document set in another family. */
  const setIn = (family: string) => ({ ...inFigtree(), design: { ...inFigtree().design, fonts: { text: [family] } } });

  /**
   * Aldus and its file host, for a signed-in build: the font route answers `faces` for the families asked
   * (or `status`), and the file host gives a signed link's bytes to this tool's own name only, as the real one does.
   */
  function fakeAldus(files: Record<string, Uint8Array>, options: { family?: string; status?: number } = {}) {
    const questions: { families: string | null; book: string | null; authorization: string | null; agent: string | null }[] = [];
    const fetched: string[] = [];
    const server: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);

      if (url.origin === "https://aldus.test" && url.pathname === "/api/cli/fonts") {
        questions.push({ families: url.searchParams.get("families"), book: url.searchParams.get("book"), authorization: headers.get("authorization"), agent: headers.get("user-agent") });
        if (options.status) return new Response("<html>No such page</html>", { status: options.status, headers: { "content-type": "text/html" } });
        if (headers.get("authorization") !== "Bearer tok_test_123") return Response.json({ ok: false, error: "invalid_token", message: "Sign in again." }, { status: 401 });
        const asked = new Set((url.searchParams.get("families") ?? "").split(",").map((name) => name.trim().toLowerCase()));
        const faces = options.family && asked.has(options.family.toLowerCase())
          ? Object.values(files).map((bytes) => ({ family: options.family, sha256: sha256Hex(bytes), bytes: bytes.length, url: `https://files.test/ws/ws_1/${sha256Hex(bytes)}?exp=1&sig=abc`, own: true }))
          : [];
        return Response.json({ ok: true, faces });
      }
      if (url.origin === "https://files.test") {
        fetched.push(url.pathname);
        const bytes = Object.values(files).find((item) => url.pathname.endsWith(sha256Hex(item)));
        // The file host refuses a caller that doesn't say who it is, and wants no sign-in token: the link is the key.
        if (headers.get("user-agent") !== CLI_USER_AGENT || headers.has("authorization") || !url.searchParams.get("sig")) return new Response("error code: 1010", { status: 403 });
        return bytes ? new Response(new Uint8Array(bytes)) : new Response("no", { status: 404 });
      }
      throw new TypeError("fetch failed");
    };
    return { server, questions, fetched };
  }

  const SIGNED_IN = { ALDUS_TOKEN: "tok_test_123", ALDUS_API_URL: "https://aldus.test" };

  it.skipIf(!WASM)("says to sign in for a family Aldus keeps for older books, when nobody is signed in", async () => {
    const { dir, env } = await bookFolder(setIn("Lato"));
    const aldus = fakeAldus({});

    const json = JSON.parse((await cli(["pages", "build", "--dpi", "20", "--json"], dir, env, aldus.server)).stdout);
    expect(json).toMatchObject({ ok: true, pageCount: 2, standIns: [{ family: "Lato", why: "sign_in" }], fontsFetched: [], fontsFromAldus: [] });
    expect(json.fontNote).toBe(
      "Sign in (`aldus login`) to draw Lato: Aldus has it, and this preview uses a stand-in. The pages Aldus lays out are drawn in the real typeface; only this preview is not.",
    );
    expect(json.diagnostics).toMatchObject([{ severity: "warning", code: "missing-font" }]);
    // Nobody is signed in: Aldus is not asked.
    expect(aldus.questions).toEqual([]);

    // Signed in to an Aldus that can't give it now, the build still lays the pages out and says what happened.
    const down = fakeAldus({}, { status: 503 });
    const said = await cli(["pages", "build", "--dpi", "20"], dir, { ...env, ...SIGNED_IN }, down.server);
    expect(said.code).toBe(0);
    expect(said.stdout).toContain("These pages use a stand-in for Lato: its font files could not be fetched (Aldus answered 503). Build again in a little while.");
    expect(said.stdout).not.toContain("aldus login");
    expect(down.questions).toMatchObject([{ families: "Lato", authorization: "Bearer tok_test_123", agent: CLI_USER_AGENT }]);
  });

  it.skipIf(!WASM || !FONT_DIR)("draws an author's own font, signed in: fetched from Aldus once, checked, and kept for the builds after", async () => {
    const files = {
      regular: new Uint8Array(await readFile(path.join(FONT_DIR!, "CourierPrime-Regular.ttf"))),
      bold: new Uint8Array(await readFile(path.join(FONT_DIR!, "CourierPrime-Bold.ttf"))),
    };
    const { dir, env } = await bookFolder(setIn("Courier Prime"));
    // The folder is a book's: Aldus is asked for that book's fonts.
    await mkdir(path.join(dir, ".aldus"), { recursive: true });
    await writeFile(path.join(dir, ".aldus", "book.json"), JSON.stringify({ bookId: "book_1", apiUrl: "https://aldus.test", links: {}, engine: { matenadar: null }, savedAt: "2026-11-30T00:00:00.000Z" }));

    // Nobody signed in: a stand-in, and the note says a sign-in would find a font added in Aldus.
    const aldus = fakeAldus(files, { family: "Courier Prime" });
    const unsigned = JSON.parse((await cli(["pages", "build", "--dpi", "20", "--json"], dir, env, aldus.server)).stdout);
    expect(unsigned).toMatchObject({ standIns: [{ family: "Courier Prime", why: "unknown" }], fontsFromAldus: [] });
    expect(unsigned.fontNote).toContain("or sign in (`aldus login`) if you added it in Aldus");
    expect(aldus.questions).toEqual([]);

    // Signed in: the pages are drawn in the font itself.
    const said = await cli(["pages", "build", "--dpi", "20"], dir, { ...env, ...SIGNED_IN }, aldus.server);
    expect(said.code).toBe(0);
    expect(said.stdout).toContain("Fetched the font files of Courier Prime from Aldus; they are kept on this computer.");
    expect(said.stdout).toContain("Problems: 0 errors, 0 warnings");
    expect(said.stdout).not.toMatch(/stand-in|public sources/);
    expect(aldus.questions).toEqual([{ families: "Courier Prime", book: "book_1", authorization: "Bearer tok_test_123", agent: CLI_USER_AGENT }]);
    expect(aldus.fetched.sort()).toEqual(Object.values(files).map((bytes) => `/ws/ws_1/${sha256Hex(bytes)}`).sort());
    expect(new Uint8Array(await readFile(path.join(fontCacheDir(env), sha256Hex(files.regular))))).toEqual(files.regular);
    const look = JSON.parse((await cli(["look", "--json"], dir, env)).stdout);
    expect(look.fontNote).toBeUndefined();
    expect(look.diagnostics).toEqual([]);

    // The next build holds the family: Aldus is not asked again, signed in or not, online or not.
    const again = JSON.parse((await cli(["pages", "build", "--dpi", "20", "--json"], dir, { ...env, ...SIGNED_IN }, aldus.server)).stdout);
    expect(again).toMatchObject({ standIns: [], fontNote: null, fontsFetched: [], fontsFromAldus: [] });
    expect([...new Set((again.facesUsed as { family: string }[]).map((face) => face.family))]).toEqual(["Courier Prime"]);
    expect(aldus.questions).toHaveLength(1);
    const offline = await buildLocalPages(dir, { dpi: 20, env, fetch: async () => { throw new TypeError("fetch failed"); } });
    expect(offline).toMatchObject({ standIns: [], fontNote: null, fingerprints: again.fingerprints });

    // On another computer, signed in to an Aldus that has no such font: said so, with where to add it.
    const other = await bookFolder(setIn("Courier Prime"));
    const none = fakeAldus(files);
    const absent = JSON.parse((await cli(["pages", "build", "--dpi", "20", "--json"], other.dir, { ...other.env, ...SIGNED_IN }, none.server)).stdout);
    expect(absent).toMatchObject({ ok: true, pageCount: 2, standIns: [{ family: "Courier Prime", why: "not_in_aldus" }] });
    expect(absent.fontNote).toContain("add it in Aldus (Settings → Fonts) or put its files in this folder's fonts/");
    expect(absent.diagnostics).toMatchObject([{ severity: "error", code: "missing-font" }]);
    expect(none.questions).toMatchObject([{ families: "Courier Prime", book: null }]);

    // An older Aldus has no such route (it answers 404): the build goes on, and never says Aldus has no such font.
    const older = fakeAldus(files, { status: 404 });
    const old = JSON.parse((await cli(["pages", "build", "--dpi", "20", "--json"], other.dir, { ...other.env, ...SIGNED_IN }, older.server)).stdout);
    expect(old).toMatchObject({ ok: true, standIns: [{ family: "Courier Prime", why: "unknown", detail: "Aldus does not give font files to this tool yet" }] });
    expect(old.fontNote).toContain("Aldus could not be asked for your own fonts (Aldus does not give font files to this tool yet)");
    expect(old.fontNote).not.toMatch(/aldus login|doesn't have/);
  });

  /** A design in `family`, with a bold heading, so a bold face that shouldn't be there shows on the page. */
  const withHeading = (family: string) => {
    const design = setIn(family);
    design.content = [
      { type: "page", id: "p1", master: "page", elements: [{ type: "text", id: "t1", x: 54, y: 54, w: 400, h: 100, text: "Trace the moon", style: "h1" }] },
      { type: "section", id: "s1", master: "page", flow: [{ type: "p", id: "a", text: "Hello shapes and moons. ".repeat(40) }] },
    ];
    return design;
  };

  it.skipIf(!WASM || !FONT_DIR)("sets a book's pages with its own folder's fonts only: another book's never reach them (7 Dec)", async () => {
    const regular = new Uint8Array(await readFile(path.join(FONT_DIR!, "CourierPrime-Regular.ttf")));
    const first = await bookFolder(withHeading("Courier Prime"));
    await mkdir(path.join(first.dir, "design", "fonts"), { recursive: true });
    await writeFile(path.join(first.dir, "design", "fonts", "CourierPrime-Regular.ttf"), regular);

    const said = await cli(["pages", "build", "--dpi", "20"], first.dir, first.env);
    expect(said.code).toBe(0);
    expect(said.stdout).toContain("Typefaces: Courier Prime (only in this folder, design/fonts/CourierPrime-Regular.ttf).");
    expect(said.stdout).toContain("Courier Prime is set from this folder's font files, which Aldus's own layout doesn't have: add it in Aldus (Settings → Fonts)");
    // Nothing of the folder is kept where another book's build reads.
    expect(existsSync(path.join(fontCacheDir(first.env), sha256Hex(regular)))).toBe(false);

    // Another book on this computer, in the same typeface, with no font file of its own: a stand-in, said so.
    const second = await bookFolder(withHeading("Courier Prime"));
    const other = await buildLocalPages(second.dir, { dpi: 20, env: first.env });
    expect(other.standIns).toEqual([{ family: "Courier Prime", why: "unknown" }]);
    expect(other.facesUsed.map((face) => face.family)).not.toContain("Courier Prime");

    // A font left by an older tool where every book's build read it (0.4.0 kept them all there) is never read either.
    await mkdir(fontCacheDir(first.env), { recursive: true });
    await writeFile(path.join(fontCacheDir(first.env), sha256Hex(regular)), regular);
    const stale = await buildLocalPages(second.dir, { dpi: 20, env: first.env });
    expect(stale.standIns).toEqual([{ family: "Courier Prime", why: "unknown" }]);
    expect(stale.fingerprints).toEqual(other.fingerprints);
  });

  it.skipIf(!WASM || !FONT_DIR)("never lets a font file replace one of Aldus's own typefaces: the pages are set as Aldus sets them (7 Dec)", async () => {
    const regular = new Uint8Array(await readFile(path.join(FONT_DIR!, "CourierPrime-Regular.ttf")));
    const bold = new Uint8Array(await readFile(path.join(FONT_DIR!, "CourierPrime-Bold.ttf")));
    // Aldus's type library, as a test gives it: Courier Prime, its regular face only, kept where the runner keeps the library.
    const typeLibrary = { faces: [["Courier Prime", sha256Hex(regular), regular.length, ""]] as unknown as typeof import("./type-library.js").TYPE_LIBRARY_FACES, zips: {} };
    const keepLibrary = async (env: NodeJS.ProcessEnv) => {
      await mkdir(path.join(runnerFilesDir(env), "aldus-fonts"), { recursive: true });
      await writeFile(path.join(runnerFilesDir(env), "aldus-fonts", sha256Hex(regular)), regular);
    };
    const offline: typeof fetch = async () => {
      throw new TypeError("fetch failed");
    };

    // What Aldus's own layout is given: the library's faces of the families the design names, and nothing else.
    const clean = await bookFolder(withHeading("Courier Prime"));
    await keepLibrary(clean.env);
    const asAldus = await buildLocalPages(clean.dir, { dpi: 20, env: clean.env, typeLibrary, fetch: offline });
    expect(asAldus).toMatchObject({ standIns: [], fontsLeftOut: [], fontSources: [{ family: "Courier Prime", from: "library" }] });
    expect([...new Set(asAldus.facesUsed.map((face) => face.weight))]).toEqual([400]);

    // A folder holding another file of that family (here its bold, which the library hasn't got), and a cache an older
    // tool filled from another book: the library's faces still set it, the folder's is left out and said so.
    const crowded = await bookFolder(withHeading("Courier Prime"));
    await keepLibrary(crowded.env);
    await mkdir(path.join(crowded.dir, "fonts"), { recursive: true });
    await writeFile(path.join(crowded.dir, "fonts", "CourierPrime-Bold.ttf"), bold);
    await mkdir(fontCacheDir(crowded.env), { recursive: true });
    await writeFile(path.join(fontCacheDir(crowded.env), sha256Hex(bold)), bold);
    const built = await buildLocalPages(crowded.dir, { dpi: 20, env: crowded.env, typeLibrary, fetch: offline });
    expect(built).toMatchObject({
      standIns: [],
      fontsLeftOut: [{ file: "fonts/CourierPrime-Bold.ttf", families: ["Courier Prime"] }],
      fontSources: [{ family: "Courier Prime", from: "library" }],
    });
    expect([...new Set(built.facesUsed.map((face) => face.weight))]).toEqual([400]);
    // The same pages as Aldus's: page for page.
    expect(built.fingerprints).toEqual(asAldus.fingerprints);

    // Without the library's word for it, the bold file would have set the heading: the check above is a real one.
    const unchecked = await buildLocalPages(crowded.dir, { dpi: 20, env: crowded.env, typeLibrary: { faces: [] as unknown as typeof typeLibrary.faces, zips: {} }, fetch: offline });
    expect(unchecked.facesUsed.map((face) => face.weight)).toContain(700);
  });

  it.skipIf(!WASM || !FONT_DIR)("says which folder font it left out, and why, in the build's answer", async () => {
    // Cormorant Garamond is one of Aldus's typefaces; this file of it is not one of the library's own.
    const { dir, env } = await bookFolder(setIn("Cormorant Garamond"));
    await mkdir(path.join(dir, "fonts"), { recursive: true });
    await copyFile(path.join(FONT_DIR!, "CormorantGaramond-VF.ttf"), path.join(dir, "fonts", "CormorantGaramond-VF.ttf"));
    const offline: typeof fetch = async () => {
      throw new TypeError("fetch failed");
    };

    const said = await cli(["pages", "build", "--dpi", "20"], dir, env, offline);
    expect(said.code).toBe(0);
    expect(said.stdout).toContain("Left out fonts/CormorantGaramond-VF.ttf: Cormorant Garamond is one of Aldus's own typefaces, so the type library's faces set it, here as in Aldus.");
    // Offline, the library's own files can't be fetched: a stand-in, said so, never the folder's file of another cut.
    expect(said.stdout).toContain("These pages use a stand-in for Cormorant Garamond");
  });

  it("reads the family names a font file gives, as the layout engine knows them", async () => {
    if (!FONT_DIR) return;
    const { fontFamiliesOf } = await import("./fonts.js");
    expect(fontFamiliesOf(new Uint8Array(await readFile(path.join(FONT_DIR, "CourierPrime-Bold.ttf"))))).toEqual(["Courier Prime"]);
    expect(fontFamiliesOf(new Uint8Array(await readFile(path.join(FONT_DIR, "CormorantGaramond-VF.ttf"))))).toContain("Cormorant Garamond");
    expect(fontFamiliesOf(new TextEncoder().encode("not a font"))).toEqual([]);
  });

  // Asks the real public font sources: run with ALDUS_TEST_NETWORK=1.
  it.skipIf(!WASM || !process.env.ALDUS_TEST_NETWORK)("draws Figtree itself with no sign-in, fetched once from its public source", async () => {
    const { dir, env } = await bookFolder(inFigtree());

    const built = await buildLocalPages(dir, { dpi: 20, env });
    expect(built).toMatchObject({ pageCount: 2, standIns: [], fontNote: null, fontsFetched: ["Figtree"], diagnostics: [] });
    expect([...new Set(built.facesUsed.map((face) => face.family))]).toEqual(["Figtree"]);

    const again = await buildLocalPages(dir, { dpi: 20, env, fetch: async () => { throw new TypeError("fetch failed"); } });
    expect(again).toMatchObject({ standIns: [], fontNote: null, fontsFetched: [], fingerprints: built.fingerprints });
  });

  for (const book of REAL_BOOKS) {
    const design = path.join(BOOKS, book, "design", "interior.json");

    it.skipIf(!WASM)(`builds the real page-built design of ${book}`, async () => {
      const { dir, env } = await bookFolder({ copy: design }, SETTINGS);
      const built = await buildLocalPages(dir, { dpi: 20, pages: [1], env });

      expect(built.pageCount).toBeGreaterThan(0);
      expect(built).toMatchObject({ designKind: "pages", skippedEdits: 0 });
      expect(built.pages[0]!.trim).toEqual({ w: 612, h: 792 });
    });
  }

  // A book that has both shapes of its design side by side: the document Aldus's own layout made, and the kept design.
  const both = REAL_BOOKS.find((name) => existsSync(path.join(BOOKS, name, "design", "book.matenadar.json"))) ?? "";
  const whole = path.join(BOOKS, both, "design", "book.matenadar.json");
  const kept = path.join(BOOKS, both, "design", "interior.json");

  it.skipIf(!both)("gives the masters the sizes and margins Aldus's own layout gives them", async () => {
    const { dir } = await bookFolder(undefined, SETTINGS);
    const read = readPageDesign(JSON.parse(await readFile(kept, "utf8")), await readBookFacts(dir));
    const server = JSON.parse(await readFile(whole, "utf8")) as { meta: unknown; design: { masters: Record<string, unknown> } };

    if (read.kind !== "pages") throw new Error("expected a design that holds its pages");
    const masters = (read.document.design as { masters: Record<string, Record<string, unknown>> }).masters;
    expect(masters.page).toEqual(server.design.masters.page);
    expect(read.document.meta).toEqual(server.meta);
    expect((read.document.content as unknown[]).length).toBeGreaterThan(0);
  });
});
