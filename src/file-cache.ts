import { constants, existsSync } from "node:fs";
import { copyFile, link, mkdir, readdir, rename, stat, statfs, unlink, utimes } from "node:fs/promises";
import path from "node:path";

import { aldusHomeDir } from "./auth.js";

/*
 * The files `aldus runner` has on this computer, by their hash:
 * `<cache>/files/<workspaceId>/<sha256>`. The local machine server keeps what it reads
 * there (it is its `MACHINE_R2_CACHE_DIR`) and checks a file's hash every time it reads
 * one, so a wrong file is simply not used.
 *
 * `aldus push` and `aldus pull` place the book's own files there, so the runner never
 * downloads what this computer already has. A file is placed without taking more disk
 * where the disk allows it (a clone of the file, else a hard link), else copied.
 * Nothing here may fail a command: whatever goes wrong, the file is left out.
 */

/** The folder is kept under this size: the least recently used files go first. */
export const FILE_CACHE_MAX_BYTES = 8 * 1024 * 1024 * 1024;
/** A plain copy is made only when the disk keeps this much free after it. */
const COPY_FREE_MARGIN_BYTES = 1024 * 1024 * 1024;

const WORKSPACE_ID = /^[A-Za-z0-9_-]{1,120}$/;
const SHA256 = /^[0-9a-f]{64}$/;

/** `~/.aldus/cache/files`: the runner's files, the folder it passes as `MACHINE_R2_CACHE_DIR`. */
export function runnerFilesDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(aldusHomeDir(env), "cache", "files");
}

export type SeedFile = { path: string; sha256: string; bytes: number };

export type SeedResult = {
  /** Files placed now. */
  placed: number;
  /** Files that were already there. */
  present: number;
  /** Files left out (no room, gone from the folder, or the disk refused). */
  skipped: number;
  /** Files removed to keep the folder under its size. */
  removed: number;
};

type Kept = { at: string; size: number; usedAt: number };

async function keptFiles(dir: string): Promise<Kept[]> {
  const kept: Kept[] = [];
  for (const folder of await readdir(dir).catch(() => [] as string[])) {
    for (const name of await readdir(path.join(dir, folder)).catch(() => [] as string[])) {
      const at = path.join(dir, folder, name);
      const info = await stat(at).catch(() => null);
      if (info?.isFile()) kept.push({ at, size: info.size, usedAt: info.mtimeMs });
    }
  }
  return kept;
}

/** Removes the least recently used files until `incoming` more bytes fit under `maxBytes`. */
async function makeRoom(dir: string, incoming: number, maxBytes: number, keep: ReadonlySet<string>): Promise<{ free: number; removed: number }> {
  const kept = await keptFiles(dir);
  let total = kept.reduce((sum, file) => sum + file.size, 0);
  let removed = 0;

  if (total + incoming > maxBytes) {
    for (const file of kept.filter((item) => !keep.has(item.at)).sort((a, b) => a.usedAt - b.usedAt)) {
      if (total + incoming <= maxBytes) break;
      await unlink(file.at).catch(() => undefined);
      total -= file.size;
      removed += 1;
    }
  }

  return { free: Math.max(0, maxBytes - total), removed };
}

/** Places one file at `target`: a clone, else a hard link, else (when `mayCopy`) a copy when the disk has room. */
async function placeFile(source: string, target: string, bytes: number, mayCopy: boolean): Promise<boolean> {
  const partial = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${Math.random().toString(36).slice(2)}`);

  try {
    // A clone shares the file's blocks and takes no more disk, yet stays its own file.
    await copyFile(source, partial, constants.COPYFILE_FICLONE_FORCE);
    // Placed now: among the last to go (a clone starts with its source's date).
    const now = new Date();
    await utimes(partial, now, now).catch(() => undefined);
    await rename(partial, target);
    return true;
  } catch {
    await unlink(partial).catch(() => undefined);
  }

  try {
    await link(source, target);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") return true;
  }

  if (!mayCopy) return false;

  try {
    const disk = await statfs(path.dirname(target));
    if (disk.bavail * disk.bsize < bytes + COPY_FREE_MARGIN_BYTES) return false;
    await copyFile(source, partial);
    await rename(partial, target);
    return true;
  } catch {
    await unlink(partial).catch(() => undefined);
    return false;
  }
}

/**
 * Places the book's files (as just pushed or pulled) into the runner's file cache.
 * Skips files already there, never throws, and does nothing without a real workspace id.
 */
export async function seedFileCache(
  bookDir: string,
  workspaceId: string | null | undefined,
  files: readonly SeedFile[],
  options: { env?: NodeJS.ProcessEnv; maxBytes?: number } = {},
): Promise<SeedResult> {
  const result: SeedResult = { placed: 0, present: 0, skipped: 0, removed: 0 };

  try {
    if (!workspaceId || workspaceId === "default" || !WORKSPACE_ID.test(workspaceId)) return result;

    const root = runnerFilesDir(options.env);
    const folder = path.join(root, workspaceId);
    const maxBytes = Math.max(0, options.maxBytes ?? FILE_CACHE_MAX_BYTES);
    const wanted = new Map<string, SeedFile>();
    for (const file of files) {
      if (SHA256.test(file.sha256) && !wanted.has(file.sha256)) wanted.set(file.sha256, file);
    }

    const missing: SeedFile[] = [];
    const now = new Date();
    for (const file of wanted.values()) {
      const target = path.join(folder, file.sha256);
      const held = await stat(target).catch(() => null);
      if (held?.isFile() && held.size === file.bytes) {
        result.present += 1;
        // In use by this book now: among the last to go (a hard link shares its date with the book's own file, so it is left alone).
        if (held.nlink === 1) await utimes(target, now, now).catch(() => undefined);
      } else {
        missing.push(file);
      }
    }
    if (missing.length === 0) return result;

    await mkdir(folder, { recursive: true });
    // A copy that takes real disk is made only on a computer where the runner has run: elsewhere nothing would read it.
    const mayCopy = existsSync(path.join(aldusHomeDir(options.env), "cache", "runner"));
    const keep = new Set([...wanted.keys()].map((sha256) => path.join(folder, sha256)));
    // Room is made only for what can be kept at all: a file larger than the whole folder is left out.
    const incoming = missing.reduce((sum, file) => sum + (file.bytes <= maxBytes ? file.bytes : 0), 0);
    const room = await makeRoom(root, Math.min(incoming, maxBytes), maxBytes, keep);
    let free = room.free;
    result.removed = room.removed;

    for (const file of missing) {
      const source = path.join(bookDir, ...file.path.split("/"));
      const info = await stat(source).catch(() => null);
      if (!info?.isFile() || info.size !== file.bytes || file.bytes > free) {
        result.skipped += 1;
        continue;
      }
      if (await placeFile(source, path.join(folder, file.sha256), file.bytes, mayCopy)) {
        result.placed += 1;
        free -= file.bytes;
      } else {
        result.skipped += 1;
      }
    }
  } catch {
    // Never a reason to fail a push or a pull.
  }

  return result;
}
