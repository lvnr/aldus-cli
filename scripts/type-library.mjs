#!/usr/bin/env node
/*
 * Writes src/type-library.ts from a checkout of the Aldus platform:
 *
 *   node scripts/type-library.mjs ../platform
 *
 * The platform indexes its type library in machine/fonts.json (family, file, SHA-256) and
 * pins where each file came from in machine/fonts.lock and engine/image/files/fonts.lock
 * (SHA-256, path, public address). This joins them by SHA-256, so `aldus pages build` can
 * fetch the same files from the same public places. Run it when the library changes.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const platform = path.resolve(process.argv[2] ?? path.join(root, "..", "platform"));

const index = JSON.parse(readFileSync(path.join(platform, "machine", "fonts.json"), "utf8"));
const sources = new Map();
const zips = new Map();

for (const lock of ["machine/fonts.lock", "engine/image/files/fonts.lock"]) {
  for (const line of readFileSync(path.join(platform, lock), "utf8").split("\n")) {
    const match = /^([0-9a-f]{64})\s+(\S+)\s+(https:\/\/\S+)$/.exec(line.trim());
    if (!match) continue;
    const [, sha256, file, url] = match;
    if (file.startsWith("zip/")) zips.set(url, sha256);
    else if (!sources.has(sha256)) sources.set(sha256, url);
  }
}

const faces = index.faces.map((face) => [face.family, face.sha256, face.bytes, sources.get(face.sha256) ?? ""]);
const usedZips = [...zips].filter(([url]) => faces.some(([, , , source]) => source.startsWith(`${url}#`)));
const missingZip = faces.find(([, , , source]) => source.includes("#") && !zips.has(source.slice(0, source.indexOf("#"))));
if (missingZip) throw new Error(`No SHA-256 is pinned for the zip of ${missingZip[3]}`);

const out = `/*
 * Aldus's type library, as its own layout knows it (the platform's machine/fonts.json,
 * built ${index.built ?? "at an unknown time"}), with the public place each file is pinned to.
 * Written by scripts/type-library.mjs: change it there, never by hand.
 *
 * Each face: [family, SHA-256, bytes, source]. The source is the file's public address,
 * "<zip address>#<path in the zip>" for a file inside a foundry's zip, or "" for a face
 * with no public address: Aldus gives its file to a signed-in build (GET /api/cli/fonts).
 */
export const TYPE_LIBRARY_FACES: readonly (readonly [family: string, sha256: string, bytes: number, source: string])[] = [
${faces.map((face) => `  ${JSON.stringify(face)},`).join("\n")}
];

/** The SHA-256 of each zip a source above names. */
export const TYPE_LIBRARY_ZIPS: Readonly<Record<string, string>> = {
${usedZips.map(([url, sha256]) => `  ${JSON.stringify(url)}: ${JSON.stringify(sha256)},`).join("\n")}
};
`;

writeFileSync(path.join(root, "src", "type-library.ts"), out);
const open = faces.filter(([, , , source]) => source).length;
console.log(`${faces.length} faces of ${new Set(faces.map(([family]) => family)).size} families (${open} with a public source) -> src/type-library.ts`);
