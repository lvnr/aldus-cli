import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";

import { afterEach, describe, expect, it } from "vitest";

import { AldusApiClient, AldusApiError } from "./api.js";
import { runnerFilesDir } from "./file-cache.js";
import {
  type AldusFace,
  aldusFontsFrom,
  ALDUS_TYPE_LIBRARY,
  type AskAldusForFonts,
  familiesIn,
  familiesNotFound,
  fontCacheDir,
  libraryFacesOf,
  loadLibraryFonts,
  plainFontIssues,
  standInNote,
  type TypeLibrary,
  unzipFiles,
} from "./fonts.js";
import { sha256Hex } from "./lock.js";
import { CLI_USER_AGENT } from "./version.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

async function home(): Promise<NodeJS.ProcessEnv> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "aldus-fonts-home-"));
  tempDirs.push(dir);
  return { ALDUS_HOME: dir };
}

const bytesOf = (text: string) => new TextEncoder().encode(text);

/** A zip of `files`, the first stored and the rest deflated, as a foundry's release zip holds its fonts. */
function zipOf(files: Record<string, Uint8Array>): Uint8Array {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  Object.entries(files).forEach(([name, data], index) => {
    const method = index === 0 ? 0 : 8;
    const packed = method === 0 ? Buffer.from(data) : deflateRawSync(data);
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(method, 10);
    head.writeUInt32LE(packed.length, 20);
    head.writeUInt32LE(data.length, 24);
    head.writeUInt16LE(nameBytes.length, 28);
    head.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, packed);
    central.push(head, nameBytes);
    offset += 30 + nameBytes.length + packed.length;
  });
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, directory, end]));
}

/** A small library of made-up faces, each with the hash of its bytes, and a fetch that serves them and counts. */
function library() {
  const regular = bytesOf("moon-regular");
  const bold = bytesOf("moon-bold");
  const zipA = bytesOf("tide-regular");
  const zipB = bytesOf("tide-display-regular ".repeat(40));
  const zip = zipOf({ "Tide/otf/Tide-Regular.otf": zipA, "Tide/otf/TideDisplay-Regular.otf": zipB, "Tide/README.txt": bytesOf("read me") });
  const zipUrl = "https://fonts.example/tide.zip";
  const lib: TypeLibrary = {
    faces: [
      ["Moon Sans", sha256Hex(regular), regular.length, "https://fonts.example/moon/Moon-Regular.otf"],
      ["Moon Sans", sha256Hex(bold), bold.length, "https://fonts.example/moon/Moon-Bold.otf"],
      ["Tide", sha256Hex(zipA), zipA.length, `${zipUrl}#Tide/otf/Tide-Regular.otf`],
      ["Tide Display", sha256Hex(zipB), zipB.length, `${zipUrl}#Tide/otf/TideDisplay-Regular.otf`],
      ["Kept Serif", sha256Hex(bytesOf("kept")), 4, ""],
    ],
    zips: { [zipUrl]: sha256Hex(zip) },
  };
  const served = new Map<string, Uint8Array>([
    ["https://fonts.example/moon/Moon-Regular.otf", regular],
    ["https://fonts.example/moon/Moon-Bold.otf", bold],
    [zipUrl, zip],
  ]);
  const asked: string[] = [];
  const fetchMock: typeof fetch = async (input) => {
    const url = String(input);
    asked.push(url);
    const body = served.get(url);
    return body ? new Response(new Uint8Array(body), { status: 200 }) : new Response("no", { status: 404 });
  };
  return { lib, served, asked, fetch: fetchMock, regular, bold, zipA, zipB, zipUrl };
}

describe("the families a design names", () => {
  it("are read as Aldus's own layout reads them: stacks, styles and runs, never a stack's own name", () => {
    const doc = {
      design: {
        fonts: { text: ["Figtree", "Noto Sans"], display: "Fraunces 72pt" },
        base: { font: "text" },
        styles: { h1: { font: "display" }, note: { font: "Lora" }, mono: { font: ["JetBrains Mono", "text"] } },
      },
      content: [{ type: "p", runs: [{ text: "a", family: "EB Garamond" }] }],
    };
    expect(familiesIn(doc).sort()).toEqual(["EB Garamond", "Figtree", "Fraunces 72pt", "JetBrains Mono", "Lora", "Noto Sans"]);
    expect(familiesIn(null)).toEqual([]);
  });
});

describe("Aldus's type library, as this tool carries it", () => {
  it("has Figtree, every face pinned by its hash to a public address", () => {
    const faces = libraryFacesOf("figtree");
    expect(faces?.map((face) => face.family)).toEqual(Array(7).fill("Figtree"));
    for (const face of faces ?? []) {
      expect(face.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(face.source).toMatch(/^https:\/\/raw\.githubusercontent\.com\/.+\/[0-9a-f]{40}\/.+\.otf$/);
    }
    expect(libraryFacesOf("No Such Face")).toBeNull();
  });

  it("names every face once, with a public https address or none, and pins every zip it names", () => {
    const seen = new Set<string>();
    for (const [family, sha256, bytes, source] of ALDUS_TYPE_LIBRARY.faces) {
      expect(family.trim()).toBe(family);
      expect(sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(seen.has(`${family}/${sha256}`)).toBe(false);
      seen.add(`${family}/${sha256}`);
      expect(bytes).toBeGreaterThan(0);
      if (source) {
        expect(source.startsWith("https://")).toBe(true);
        if (source.includes("#")) expect(ALDUS_TYPE_LIBRARY.zips[source.slice(0, source.indexOf("#"))]).toMatch(/^[0-9a-f]{64}$/);
      }
    }
    // The variable Fraunces the page-design guidance names is one of them.
    expect(libraryFacesOf("Fraunces")?.every((face) => face.source)).toBe(true);
  });
});

describe("fetching the library's faces for a local build", () => {
  it("fetches every face of a named family with no sign-in, checks each hash, and keeps them where the runner looks", async () => {
    const env = await home();
    const { lib, asked, fetch, regular, bold } = library();

    const first = await loadLibraryFonts(["moon sans", "Not In The Library"], { env, fetch, library: lib });
    expect(first.fonts.map((face) => face.sha256).sort()).toEqual([sha256Hex(regular), sha256Hex(bold)].sort());
    expect(first.fetched).toEqual(["Moon Sans"]);
    expect(first.unavailable.size).toBe(0);
    expect(asked.sort()).toEqual(["https://fonts.example/moon/Moon-Bold.otf", "https://fonts.example/moon/Moon-Regular.otf"]);

    // Kept as the runner keeps the library's files: `<cache>/files/aldus-fonts/<sha256>`.
    const kept = path.join(runnerFilesDir(env), "aldus-fonts", sha256Hex(regular));
    expect(new Uint8Array(await readFile(kept))).toEqual(regular);

    // The next build asks the internet for nothing.
    asked.length = 0;
    const second = await loadLibraryFonts(["Moon Sans"], { env, fetch, library: lib });
    expect(second.fonts).toHaveLength(2);
    expect(second.fetched).toEqual([]);
    expect(asked).toEqual([]);

    // A kept file that no longer matches its hash is not used: it is fetched again.
    await writeFile(kept, "spoiled");
    const third = await loadLibraryFonts(["Moon Sans"], { env, fetch, library: lib });
    expect(third.fonts).toHaveLength(2);
    expect(asked).toEqual(["https://fonts.example/moon/Moon-Regular.otf"]);
    expect(new Uint8Array(await readFile(kept))).toEqual(regular);
  });

  it("takes faces out of a foundry's zip, checking the zip and each file, and keeps the zip's other faces too", async () => {
    const env = await home();
    const { lib, asked, fetch, zipA, zipB, zipUrl } = library();

    const got = await loadLibraryFonts(["Tide"], { env, fetch, library: lib });
    expect(got.fonts.map((face) => face.sha256)).toEqual([sha256Hex(zipA)]);
    expect(got.fetched).toEqual(["Tide"]);
    expect(asked).toEqual([zipUrl]);
    // The zip's other face is here for the day a design names it.
    expect(existsSync(path.join(runnerFilesDir(env), "aldus-fonts", sha256Hex(zipB)))).toBe(true);
    asked.length = 0;
    expect((await loadLibraryFonts(["Tide Display"], { env, fetch, library: lib })).fonts.map((face) => face.sha256)).toEqual([sha256Hex(zipB)]);
    expect(asked).toEqual([]);

    expect([...unzipFiles(zipOf({ "a.txt": bytesOf("stored"), "b/c.txt": bytesOf("deflated ".repeat(30)) }), new Set(["b/c.txt"])).entries()]).toEqual([
      ["b/c.txt", bytesOf("deflated ".repeat(30))],
    ]);
  });

  it("never uses a file that fails its hash, and says why a family could not be had", async () => {
    const env = await home();
    const { lib, served, fetch, bold } = library();

    served.set("https://fonts.example/moon/Moon-Regular.otf", bytesOf("not the pinned file"));
    const damaged = await loadLibraryFonts(["Moon Sans"], { env, fetch, library: lib });
    expect(damaged.fonts.map((face) => face.sha256)).toEqual([sha256Hex(bold)]);
    expect(damaged.unavailable.get("moon sans")).toEqual({ family: "Moon Sans", why: "download", partial: true, detail: "a file arrived damaged" });

    let tries = 0;
    const offline: typeof fetch = async () => {
      tries += 1;
      throw new TypeError("fetch failed");
    };
    const none = await loadLibraryFonts(["Moon Sans", "Tide", "Kept Serif"], { env: await home(), fetch: offline, library: lib });
    expect(none.fonts).toEqual([]);
    // A place that can't be reached is not asked again for the zip after its files failed.
    expect(tries).toBe(2);
    expect(none.unavailable.get("moon sans")).toEqual({ family: "Moon Sans", why: "download", partial: false, detail: "this computer could not reach fonts.example" });
    expect(none.unavailable.get("tide")).toMatchObject({ why: "download" });
    // A face with no public address is Aldus's to give: with nobody signed in, signing in is what would fetch it.
    expect(none.unavailable.get("kept serif")).toEqual({ family: "Kept Serif", why: "sign_in", partial: false });

    const refused: typeof fetch = async () => new Response("slow down", { status: 429 });
    const refusedResult = await loadLibraryFonts(["Moon Sans"], { env: await home(), fetch: refused, library: lib });
    expect(refusedResult.unavailable.get("moon sans")?.detail).toBe("fonts.example answered 429");
  });
});

/** Aldus as the font route answers, over the made-up library: the families asked for, counted, and its file host behind signed links. */
function aldusWith(faces: (AldusFace & { data: Uint8Array })[], files = new Map<string, Uint8Array>()) {
  const questions: string[][] = [];
  for (const face of faces) files.set(face.url, face.data);
  const ask: AskAldusForFonts = async (families) => {
    questions.push([...families]);
    const wanted = new Set(families.map((name) => name.toLowerCase()));
    return { faces: faces.filter((face) => wanted.has(face.family.toLowerCase())).map(({ data: _data, ...face }) => face) };
  };
  return { ask, questions, files };
}

const signed = (workspace: string, data: Uint8Array) => `https://files.example/ws/${workspace}/${sha256Hex(data)}?exp=1&sig=abc`;

describe("asking Aldus, signed in, for the faces that have no public source", () => {
  it("fetches a family Aldus keeps and an author's own font from Aldus, checks each hash, and keeps them for later builds", async () => {
    const env = await home();
    const { lib, served, asked, fetch, regular, bold } = library();
    const kept = bytesOf("kept");
    const hand = bytesOf("shapes-hand-regular");
    const handBold = bytesOf("shapes-hand-bold");
    const aldus = aldusWith(
      [
        { family: "Kept Serif", sha256: sha256Hex(kept), bytes: 4, url: signed("aldus-fonts", kept), data: kept },
        { family: "Moon Sans", sha256: sha256Hex(regular), bytes: regular.length, url: signed("aldus-fonts", regular), data: regular },
        { family: "Moon Sans", sha256: sha256Hex(bold), bytes: bold.length, url: signed("aldus-fonts", bold), data: bold },
        { family: "Shapes Hand", sha256: sha256Hex(hand), bytes: hand.length, url: signed("ws_1", hand), own: true, data: hand },
        { family: "Shapes Hand", sha256: sha256Hex(handBold), bytes: handBold.length, url: signed("ws_1", handBold), own: true, data: handBold },
      ],
      served,
    );
    const headers: (string | null)[] = [];
    const counting: typeof fetch = async (input, init) => {
      headers.push(new Headers(init?.headers).get("user-agent"), new Headers(init?.headers).get("authorization"));
      return fetch(input, init);
    };

    const first = await loadLibraryFonts(["kept serif", "Moon Sans", "SHAPES HAND", "No Such Face"], { env, fetch: counting, library: lib, aldus: aldus.ask });
    expect(first.fonts.map((face) => face.sha256).sort()).toEqual([kept, regular, bold, hand, handBold].map(sha256Hex).sort());
    // One question for every family not held, by the library's name where it has one.
    expect(aldus.questions).toEqual([["Kept Serif", "Moon Sans", "SHAPES HAND", "No Such Face"]]);
    expect(first.fetched).toEqual(["Kept Serif", "Moon Sans", "Shapes Hand"]);
    expect(first.fromAldus).toEqual(["Kept Serif", "Moon Sans", "Shapes Hand"]);
    // What Aldus gave is not asked of its public source too; the file host is asked as this tool, with no sign-in token.
    expect(asked.every((url) => url.startsWith("https://files.example/"))).toBe(true);
    expect(asked).toHaveLength(5);
    expect(new Set(headers)).toEqual(new Set([CLI_USER_AGENT, null]));
    // Signed in, a name Aldus has no font for is said to be absent from Aldus.
    expect([...first.unavailable.values()]).toEqual([{ family: "No Such Face", why: "not_in_aldus", partial: false }]);

    // The library's faces are kept where the public ones are; the author's own where every later build reads them.
    expect(new Uint8Array(await readFile(path.join(runnerFilesDir(env), "aldus-fonts", sha256Hex(kept))))).toEqual(kept);
    expect(new Uint8Array(await readFile(path.join(fontCacheDir(env), sha256Hex(hand))))).toEqual(hand);
    expect(existsSync(path.join(runnerFilesDir(env), "aldus-fonts", sha256Hex(hand)))).toBe(false);

    // The next build holds the library's faces: Aldus is asked only for what is still not here, and nothing is fetched twice.
    aldus.questions.length = 0;
    asked.length = 0;
    const second = await loadLibraryFonts(["Kept Serif", "Moon Sans"], { env, fetch: counting, library: lib, aldus: aldus.ask });
    expect(second.fonts).toHaveLength(3);
    expect(second).toMatchObject({ fetched: [], fromAldus: [] });
    expect(aldus.questions).toEqual([]);
    expect(asked).toEqual([]);
    // An own font the build already has (from the font cache) is not fetched again.
    const third = await loadLibraryFonts(["Shapes Hand"], { env, fetch: counting, library: lib, aldus: aldus.ask, have: new Set([sha256Hex(hand), sha256Hex(handBold)]) });
    expect(third).toMatchObject({ fonts: [], fetched: [] });
    expect(third.had.has("shapes hand")).toBe(true);
    expect(third.unavailable.size).toBe(0);
    expect(asked).toEqual([]);
  });

  it("falls back to the public sources when Aldus is an older one, can't be asked, or the sign-in has ended, and says which", async () => {
    const { lib, asked, fetch } = library();
    const older = aldusFontsFrom({ getFonts: async () => Promise.reject(new AldusApiError("Not found", 404)) });

    const first = await loadLibraryFonts(["Moon Sans", "Kept Serif", "My Hand"], { env: await home(), fetch, library: lib, aldus: older });
    // The open faces still come from their public sources.
    expect(first.fetched).toEqual(["Moon Sans"]);
    expect(first.fromAldus).toEqual([]);
    expect(asked.sort()).toEqual(["https://fonts.example/moon/Moon-Bold.otf", "https://fonts.example/moon/Moon-Regular.otf"]);
    expect(first.unavailable.get("kept serif")).toEqual({ family: "Kept Serif", why: "download", partial: false, detail: "Aldus does not give font files to this tool yet" });
    expect(first.unavailable.get("my hand")).toEqual({ family: "My Hand", why: "unknown", partial: false, detail: "Aldus does not give font files to this tool yet" });

    for (const [failure, detail] of [
      [new AldusApiError("down", 503), "Aldus answered 503"],
      [new TypeError("fetch failed"), "this computer could not reach Aldus"],
      [Object.assign(new Error("timed out"), { name: "TimeoutError" }), "Aldus took too long to answer"],
    ] as const) {
      const failing = aldusFontsFrom({ getFonts: async () => Promise.reject(failure) });
      const got = await loadLibraryFonts(["Moon Sans", "Kept Serif"], { env: await home(), fetch, library: lib, aldus: failing });
      expect(got.fetched).toEqual(["Moon Sans"]);
      expect(got.unavailable.get("kept serif")).toMatchObject({ why: "download", detail });
    }

    // A sign-in that has ended is no sign-in: the same answer as with nobody signed in.
    const ended = aldusFontsFrom({ getFonts: async () => Promise.reject(new AldusApiError("ended", 401)) });
    const out = await loadLibraryFonts(["Moon Sans", "Kept Serif", "My Hand"], { env: await home(), fetch, library: lib, aldus: ended });
    expect(out.fetched).toEqual(["Moon Sans"]);
    expect([...out.unavailable.values()]).toEqual([{ family: "Kept Serif", why: "sign_in", partial: false }]);
  });

  it("never uses a file from Aldus that fails its hash, takes only what it asked for, and asks for many families a few at a time", async () => {
    const env = await home();
    const { lib, served, asked, fetch, regular, bold } = library();
    const kept = bytesOf("kept");
    const hand = bytesOf("shapes-hand-regular");
    const stray = bytesOf("another-family");
    const aldus = aldusWith(
      [
        // The library's face arrives damaged from Aldus, and the author's own too; a link to nowhere; a face nobody asked for.
        { family: "Moon Sans", sha256: sha256Hex(regular), url: signed("aldus-fonts", regular), data: bytesOf("spoiled") },
        { family: "Moon Sans", sha256: sha256Hex(bold), url: signed("aldus-fonts", bold), data: bold },
        { family: "Kept Serif", sha256: sha256Hex(kept), url: "https://files.example/gone", data: kept },
        { family: "Shapes Hand", sha256: sha256Hex(hand), url: signed("ws_1", hand), own: true, data: bytesOf("spoiled too") },
      ],
      served,
    );
    served.delete("https://files.example/gone");
    const ask: AskAldusForFonts = async (families) => {
      const answer = await aldus.ask(families);
      return answer.faces ? { faces: [...answer.faces, { family: "Unasked", sha256: sha256Hex(stray), url: "https://files.example/stray" }, { family: "Moon Sans", sha256: "not-a-hash", url: "file:///etc/hosts" }] } : answer;
    };

    const got = await loadLibraryFonts(["Moon Sans", "Kept Serif", "Shapes Hand"], { env, fetch, library: lib, aldus: ask });
    // The damaged library face is fetched from its public source instead; the good one came from Aldus.
    expect(got.fonts.map((face) => face.sha256).sort()).toEqual([regular, bold].map(sha256Hex).sort());
    expect(got.fromAldus).toEqual(["Moon Sans"]);
    expect(asked).toContain("https://fonts.example/moon/Moon-Regular.otf");
    expect(asked).not.toContain("https://fonts.example/moon/Moon-Bold.otf");
    expect(asked).not.toContain("https://files.example/stray");
    expect(asked.some((url) => url.startsWith("file:"))).toBe(false);
    expect(got.unavailable.get("kept serif")).toEqual({ family: "Kept Serif", why: "download", partial: false, detail: "files.example answered 404" });
    expect(got.unavailable.get("shapes hand")).toEqual({ family: "Shapes Hand", why: "download", partial: false, detail: "a file arrived damaged" });
    expect(existsSync(path.join(fontCacheDir(env), sha256Hex(hand)))).toBe(false);

    // More families than one question takes: asked forty at a time.
    const many = aldusWith([]);
    const names = Array.from({ length: 85 }, (_, at) => `Family ${at}`);
    const none = await loadLibraryFonts(names, { env, fetch, library: lib, aldus: many.ask });
    expect(many.questions.map((question) => question.length)).toEqual([40, 40, 5]);
    expect(none.unavailable.size).toBe(85);
    expect([...none.unavailable.values()].every((item) => item.why === "not_in_aldus")).toBe(true);
  });

  it("asks the route as the tool's other requests do: the sign-in's token, this tool's name, the book when the folder is one's", async () => {
    const seen: { url: string; authorization: string | null; agent: string | null }[] = [];
    const answers: Response[] = [];
    const server: typeof fetch = async (input, init) => {
      seen.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization"), agent: new Headers(init?.headers).get("user-agent") });
      return answers.shift() ?? new Response("<html>Not found</html>", { status: 404, headers: { "content-type": "text/html" } });
    };
    const api = new AldusApiClient({ apiUrl: "https://aldus.example", token: "tok_test_123", fetch: server });
    const face = { family: "Lato", sha256: "a".repeat(64), bytes: 10, url: "https://files.example/ws/aldus-fonts/a?sig=1" };

    answers.push(Response.json({ ok: true, faces: [face] }));
    expect(await api.getFonts(["Lato", "Shapes Hand"], "book_1")).toEqual([face]);
    expect(seen).toEqual([{ url: "https://aldus.example/api/cli/fonts?families=Lato%2CShapes+Hand&book=book_1", authorization: "Bearer tok_test_123", agent: CLI_USER_AGENT }]);

    // An older Aldus has no such route; a page from something in between is no answer either.
    await expect(api.getFonts(["Lato"])).rejects.toMatchObject({ status: 404 });
    expect(seen[1]!.url).toBe("https://aldus.example/api/cli/fonts?families=Lato");
    answers.push(new Response("<html>Sign in</html>", { status: 200, headers: { "content-type": "text/html" } }));
    await expect(api.getFonts(["Lato"])).rejects.toBeInstanceOf(AldusApiError);
    expect(await aldusFontsFrom(api, "book_1")(["Lato"])).toEqual({ faces: null, why: "failed", detail: "Aldus does not give font files to this tool yet" });
    answers.push(Response.json({ ok: false, error: "invalid_token", message: "Your sign-in to Aldus has ended or is invalid. Sign in again." }, { status: 401 }));
    expect(await aldusFontsFrom(api)(["Lato"])).toEqual({ faces: null, why: "signed_out" });
  });
});

describe("what a build says about a typeface it could not draw", () => {
  it("says once, in plain words, that the pages use a stand-in, and why", () => {
    expect(standInNote([])).toBeNull();

    const offline = standInNote([{ family: "Figtree", why: "download", detail: "this computer could not reach raw.githubusercontent.com" }])!;
    expect(offline).toBe(
      "These pages use a stand-in for Figtree: its font files could not be fetched (this computer could not reach raw.githubusercontent.com). Build again when this computer is online. The pages Aldus lays out are drawn in the real typeface; only this preview is not.",
    );

    // A file that could not be fetched needs no sign-in: none would help.
    expect(offline).not.toMatch(/aldus login|sign in/i);
    expect(standInNote([{ family: "Lato", why: "download", detail: "Aldus answered 503" }])).toContain("could not be fetched (Aldus answered 503). Build again in a little while.");

    // Nobody signed in: Aldus has the families it keeps for older books, and may have a font of the author's own.
    expect(standInNote([{ family: "Lato", why: "sign_in" }])).toBe(
      "Sign in (`aldus login`) to draw Lato: Aldus has it, and this preview uses a stand-in. The pages Aldus lays out are drawn in the real typeface; only this preview is not.",
    );
    const several = standInNote([
      { family: "Lato", why: "sign_in" },
      { family: "Vollkorn", why: "sign_in" },
      { family: "My Hand", why: "unknown" },
    ])!;
    expect(several).toContain("Sign in (`aldus login`) to draw Lato and Vollkorn: Aldus has them, and this preview uses stand-ins.");
    expect(several).toContain(
      "These pages use a stand-in for My Hand: it is not in Aldus's type library, and this folder has no font file for it. Check the name; for a font of your own, put its files in this folder's fonts/ (or name their folder with --font-dir), or sign in (`aldus login`) if you added it in Aldus.",
    );

    // Signed in, and Aldus has no such font: no sign-in is asked for again; the font is to be added, in Aldus or in the folder.
    const absent = standInNote([{ family: "My Hand", why: "not_in_aldus" }])!;
    expect(absent).toBe(
      "These pages use a stand-in for My Hand: Aldus doesn't have it (not in its type library, not among your fonts), and this folder has no font file for it. Check the name; for a font of your own, add it in Aldus (Settings → Fonts) or put its files in this folder's fonts/ (or name their folder with --font-dir).",
    );
    // Signed in, but Aldus could not be asked: it says so, and never that Aldus has none.
    const unasked = standInNote([{ family: "My Hand", why: "unknown", detail: "Aldus answered 503" }])!;
    expect(unasked).toContain("Aldus could not be asked for your own fonts (Aldus answered 503)");
    expect(`${absent} ${unasked}`).not.toMatch(/aldus login|sign in/i);
  });

  it("turns the engine's lines about a missing family into one plain line, and says what its stand-in line means", () => {
    // What the layout engine says, word for word, when Figtree is not there and Fraunces is.
    const engine = [
      { severity: "error" as const, code: "compiler", message: "no font found for Figtree" },
      { severity: "warning" as const, code: "compiler", message: "unknown font family: figtree" },
      { severity: "warning" as const, code: "compiler", message: "unknown font family: figtree" },
      { severity: "warning" as const, code: "fallback-font", page: 1, message: '"Fraunces" is used but no style names it (a fallback for missing glyphs?) on pages 1, 2' },
      { severity: "warning" as const, code: "widow", page: 3, message: "p4 carries one line to the top of page 3" },
    ];
    expect(familiesNotFound(engine)).toEqual(["figtree"]);
    expect(familiesNotFound([{ severity: "error", code: "compiler", message: "lettering: no font found for Lora, Moon Sans" }])).toEqual(["lora", "moon sans"]);

    const plain = plainFontIssues(engine, [{ family: "Figtree", why: "download" }]);
    expect(plain.map((issue) => `${issue.severity} ${issue.code}: ${issue.message}`)).toEqual([
      "warning missing-font: No font for Figtree here: its text is drawn in a stand-in.",
      "warning fallback-font: Fraunces is drawn on pages 1, 2 as the stand-in for Figtree, which could not be loaded here.",
      "warning widow: p4 carries one line to the top of page 3",
    ]);

    // With every family here, the same engine line is a true finding about the design, said plainly.
    const real = plainFontIssues([{ severity: "warning", code: "fallback-font", page: 4, message: '"Noto Sans" is used but no style names it (a fallback for missing glyphs?) on pages 4' }], []);
    expect(real).toEqual([
      { severity: "warning", code: "fallback-font", page: 4, message: "Some characters on page 4 are drawn in Noto Sans, a typeface the design doesn't name: the design's own typefaces don't have them." },
    ]);

    // A name no font answers to is for the design to put right.
    expect(plainFontIssues([], [{ family: "My Hand", why: "unknown" }])[0]).toMatchObject({ severity: "error", code: "missing-font" });
  });
});
