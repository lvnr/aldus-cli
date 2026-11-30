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
import { buildLocalPages, MATENADAR_WASM_SHORT_REV } from "./wasm.js";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The layout engine, where this computer has it: `ALDUS_TEST_WASM`, the tool's own cache, or a platform checkout beside this one. */
const WASM = [
  process.env.ALDUS_TEST_WASM ?? "",
  path.join(os.homedir(), ".aldus", "cache", "wasm", MATENADAR_WASM_SHORT_REV, "matenadar.wasm"),
  path.join(PKG_ROOT, "..", "platform", "public", "matenadar", MATENADAR_WASM_SHORT_REV, "matenadar.wasm"),
].find((candidate) => candidate && existsSync(candidate));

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

async function cli(argv: string[], cwd: string, env: NodeJS.ProcessEnv) {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, { cwd, env, stdout: (chunk) => (stdout += chunk), stderr: (chunk) => (stderr += chunk) });
  return { code, stdout, stderr };
}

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
    expect(message).toContain("With `aldus runner` running, that layout happens on this computer.");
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
