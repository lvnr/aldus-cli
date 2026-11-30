import { readFile } from "node:fs/promises";
import path from "node:path";

import { LOCK_DIR } from "./lock.js";

/*
 * A book's page design (`design/interior.json`) as the layout engine takes it.
 *
 * Three shapes are kept in a book:
 *  - a whole Matenadar document (`matenadar`, `design`, `content`): laid out as it is;
 *  - a design whose first kept edit sets every page (`{ "op": "set", "path": "/content",
 *    "value": [ …pages… ] }`): the pages are in the design, so it builds here too, with
 *    the book's title, author, language and trim, which such a design leaves to the book;
 *  - a design for a book written in chapters: Aldus sets its pages from the chapters,
 *    so there is nothing here to lay out.
 */

export type Edit = Record<string, unknown>;
/** A batch of edits kept together: where it starts in the list, and how many it holds. */
export type EditBatch = [start: number, count: number];

export type PageMargins = { top: number; bottom: number; inside: number; outside: number };

/** What the book itself gives a design that holds its pages: sizes in points. */
export type BookFacts = {
  title?: string;
  author?: string;
  lang?: string;
  widthPt?: number;
  heightPt?: number;
  margins?: PageMargins;
};

export type PageDesign =
  | { kind: "whole" | "pages"; document: Record<string, unknown>; edits: Edit[]; batches: EditBatch[]; unsizedMasters: string[] }
  | { kind: "chapters" };

/** The fields Aldus keeps on a design beside the document's own. */
const ALDUS_FIELDS = ["version", "engine", "preset", "template", "status", "decision", "finalized_at", "edits", "edit_batches"];

/** The margins Aldus gives a page that names none, in inches. */
export const DEFAULT_MARGINS_IN = { gutter: 0.5, outer: 0.35, top: 0.8, bottom: 0.65 };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const inchesToPoints = (inches: number): number => Math.round(inches * 72 * 1000) / 1000;

/** "8.5x11" (inches) as its two sides; null for anything else. */
export function parseTrim(raw: unknown): { widthIn: number; heightIn: number } | null {
  if (typeof raw !== "string") return null;
  const match = /^(\d+(?:\.\d+)?)\s*[x×]\s*(\d+(?:\.\d+)?)$/i.exec(raw.trim());
  if (!match) return null;
  const widthIn = Number(match[1]);
  const heightIn = Number(match[2]);
  return widthIn > 0 && heightIn > 0 ? { widthIn, heightIn } : null;
}

/** Every page of a design that keeps them as its first edit; null for any other design. */
export function pagesOfDesign(design: unknown): unknown[] | null {
  if (!isObject(design) || design.template !== undefined) return null;
  if (design.design !== undefined && !isObject(design.design)) return null;

  const first = Array.isArray(design.edits) ? design.edits[0] : null;
  if (!isObject(first) || first.op !== "set" || first.path !== "/content" || first.id !== undefined) return null;
  if (first.at !== undefined && first.at !== "") return null;

  return Array.isArray(first.value) && first.value.length > 0 ? first.value : null;
}

function holdsItsPages(design: Record<string, unknown>): boolean {
  return (
    typeof design.matenadar === "string" &&
    design.template === undefined &&
    Array.isArray(design.content) &&
    design.content.length > 0 &&
    (design.design === undefined || isObject(design.design))
  );
}

/** The batches a design records (`edit_batches`) that fit `count` edits, moved back by `skip` edits. */
function batchesOf(design: Record<string, unknown>, count: number, skip: number): EditBatch[] {
  const batches: EditBatch[] = [];
  let end = 0;
  for (const item of Array.isArray(design.edit_batches) ? design.edit_batches : []) {
    if (!Array.isArray(item) || item.length !== 2) continue;
    const start = Number(item[0]) - skip;
    const size = Number(item[1]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(size)) continue;
    if (start < end || size < 1 || start + size > count) continue;
    batches.push([start, size]);
    end = start + size;
  }
  return batches;
}

/** The masters that name no page size of their own, so take the book's trim. */
function unsizedMastersOf(design: unknown): string[] {
  if (!isObject(design) || !isObject(design.masters)) return [];
  return Object.entries(design.masters)
    .filter(([, master]) => isObject(master) && ["width", "height", "extends", "grow"].every((key) => master[key] === undefined))
    .map(([name]) => name);
}

/** Reads a kept design into the document the engine lays out, and the edits to replay over it. */
export function readPageDesign(design: unknown, book: BookFacts = {}): PageDesign {
  if (!isObject(design)) return { kind: "chapters" };

  const kept = (Array.isArray(design.edits) ? design.edits : []).filter(isObject);
  const pages = holdsItsPages(design) ? null : pagesOfDesign(design);

  if (pages) {
    const edits = kept.slice(1);
    const unsized = unsizedMastersOf(design.design);
    const named = Object.fromEntries(
      Object.entries({ title: book.title, author: book.author, lang: book.lang }).filter(([, value]) => typeof value === "string" && value.trim()),
    );
    let inner = isObject(design.design) ? design.design : null;

    if (inner && isObject(inner.masters) && book.widthPt && book.heightPt) {
      const masters = { ...inner.masters };
      for (const name of unsized) {
        const master = masters[name] as Record<string, unknown>;
        masters[name] = {
          width: book.widthPt,
          height: book.heightPt,
          ...(book.margins && master.margins === undefined ? { margins: book.margins } : {}),
          ...master,
        };
      }
      inner = { ...inner, masters };
    }

    return {
      kind: "pages",
      document: {
        matenadar: typeof design.matenadar === "string" ? design.matenadar : "1",
        meta: { title: "", ...named, ...(isObject(design.meta) ? design.meta : {}) },
        ...(inner ? { design: inner } : {}),
        content: pages,
      },
      edits,
      batches: batchesOf(design, edits.length, 1),
      unsizedMasters: book.widthPt && book.heightPt ? [] : unsized,
    };
  }

  if ("matenadar" in design) {
    const document = { ...design };
    for (const field of ALDUS_FIELDS) delete document[field];
    return { kind: "whole", document, edits: kept, batches: batchesOf(design, kept.length, 0), unsizedMasters: [] };
  }

  return { kind: "chapters" };
}

/** How many times the engine is asked to take a run of edits before the rest are left out. */
const MAX_APPLY_TRIES = 200;

/** Thrown by `apply` when the engine can't apply edits at all (an older engine): the replay stops. */
export class CannotApplyError extends Error {}

/**
 * Replays kept edits with `apply` (one whole change per call; it throws when the engine
 * refuses it). All of them go first; a refused run is halved until the batch that doesn't
 * fit is found, and that batch is left out whole. Returns how many edits were left out.
 */
export function replayEdits(apply: (ops: Edit[]) => void, edits: readonly Edit[], batches: readonly EditBatch[] = []): number {
  const groups: number[][] = [];
  let next = 0;
  for (const [start, size] of batches) {
    for (; next < start; next += 1) groups.push([next]);
    groups.push(Array.from({ length: size }, (_, offset) => start + offset));
    next = start + size;
  }
  for (; next < edits.length; next += 1) groups.push([next]);

  let skipped = 0;
  let tries = 0;
  const run = (from: number, to: number): void => {
    const ops = groups.slice(from, to).flat().map((index) => edits[index]!);
    if (tries >= MAX_APPLY_TRIES) {
      skipped += ops.length;
      return;
    }
    tries += 1;
    try {
      apply(ops);
      return;
    } catch (error) {
      if (error instanceof CannotApplyError) throw error;
      if (to - from === 1) {
        skipped += ops.length;
        return;
      }
    }
    const middle = from + Math.ceil((to - from) / 2);
    run(from, middle);
    run(middle, to);
  };

  if (groups.length > 0) run(0, groups.length);
  return skipped;
}

/** `.aldus/settings.json`: the book's settings as `aldus pull` brings them. */
export const SETTINGS_REL_PATH = `${LOCK_DIR}/settings.json`;

export type LocalBookFacts = BookFacts & {
  /** Whether the folder has the book's settings at all. */
  hasSettings: boolean;
  /** The trim as the settings name it ("8.5x11"), when they do. */
  trim: string | null;
};

function settingOf(settings: Record<string, unknown>, key: string): unknown {
  const entry = settings[key];
  return isObject(entry) && "value" in entry ? entry.value : entry;
}

function marginsOf(raw: unknown): PageMargins {
  const given = isObject(raw) ? raw : {};
  const inches = (value: unknown, fallback: number) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback);
  return {
    top: inchesToPoints(inches(given.top_in, DEFAULT_MARGINS_IN.top)),
    bottom: inchesToPoints(inches(given.bottom_in, DEFAULT_MARGINS_IN.bottom)),
    inside: inchesToPoints(inches(given.gutter_in, DEFAULT_MARGINS_IN.gutter)),
    outside: inchesToPoints(inches(given.outer_in, DEFAULT_MARGINS_IN.outer)),
  };
}

/**
 * The book's title, author, language and trim from the local copy (`.aldus/settings.json`),
 * in points. `trimOverride` ("8.5x11", inches) wins over the settings' own trim.
 */
export async function readBookFacts(bookDir: string, trimOverride?: string | null): Promise<LocalBookFacts> {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(await readFile(path.join(bookDir, ...SETTINGS_REL_PATH.split("/")), "utf8"));
  } catch {
    parsed = null;
  }

  const file = isObject(parsed) ? parsed : null;
  const settings = file && isObject(file.settings) ? file.settings : {};
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
  const named = text(settingOf(settings, "setting:trim")) ?? null;
  const trim = parseTrim(trimOverride) ?? parseTrim(named);

  return {
    hasSettings: file !== null,
    trim: parseTrim(named) ? named : null,
    title: text(file?.title),
    author: text(settingOf(settings, "setting:pen_name")),
    lang: text(settingOf(settings, "setting:language")),
    ...(trim ? { widthPt: inchesToPoints(trim.widthIn), heightPt: inchesToPoints(trim.heightIn) } : {}),
    margins: marginsOf(settingOf(settings, "setting:print_margins")),
  };
}

/** What to say when a design's pages take the book's trim and the folder doesn't name it. */
export function missingTrimMessage(docRel: string, facts: LocalBookFacts, masters: readonly string[]): string {
  const which = masters.length === 1 ? `master "${masters[0]}" names` : `masters (${masters.join(", ")}) name`;
  const missing = facts.hasSettings
    ? `the book's settings here (${SETTINGS_REL_PATH}) have no \`setting:trim\`. Set the book's trim in Aldus and run \`aldus pull\``
    : `this folder has no ${SETTINGS_REL_PATH}, where \`aldus pull\` keeps the book's settings (the trim is \`setting:trim\`). Run \`aldus pull\``;
  return `The pages in ${docRel} take the book's trim (its ${which} no page size), and ${missing}, or give the trim here: \`aldus pages build --trim 8.5x11\` (width x height, in inches).`;
}

/** What to say for a design that holds no pages: its book is written in chapters, and Aldus sets them. */
export function chaptersDesignMessage(docRel: string): string {
  return [
    `${docRel} holds no pages to lay out here. The pages of a book written in chapters are laid out by Aldus from its chapters: run \`aldus push\`, then have Aldus lay them out (the connector's lay_out_pages, or the Pages room).`,
    "With `aldus runner` running, Aldus may do that layout on this computer.",
    'A book built page by page builds here when its design holds the pages: a whole Matenadar document (`matenadar`, `design`, `content`), or a design whose first kept edit sets every page (`{ "op": "set", "path": "/content", "value": [ …pages… ] }`).',
  ].join(" ");
}

/** What to say when the book has no page design at all. */
export const NO_DESIGN_MESSAGE = [
  "This book has no page design yet (design/interior.json).",
  'For a book built page by page, write design/interior.json yourself, as a whole Matenadar document (`matenadar`, `design`, `content`) or as a design whose first kept edit sets every page (`{ "op": "set", "path": "/content", "value": [ …pages… ] }`), then `aldus pages build` and `aldus push`: Aldus does not need to lay anything out first.',
  "For a book written in chapters, `aldus push` and have Aldus lay the pages out from its chapters (the connector's lay_out_pages, or the Pages room).",
].join(" ");
