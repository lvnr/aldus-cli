import { open, stat } from "node:fs/promises";

import { normalizeApiUrl } from "./auth.js";
import { sha256Hex } from "./lock.js";
import { CLI_USER_AGENT } from "./version.js";

export { CLI_USER_AGENT };
export const MULTIPART_THRESHOLD_BYTES = 95 * 1024 * 1024; // 95 MiB
export const DEFAULT_PART_BYTES = 16 * 1024 * 1024; // 16 MiB
const PARTS_CONCURRENCY = 3;
const PART_MAX_ATTEMPTS = 3;

export type CheckpointFileEntry = {
  path: string;
  sha256: string;
  bytes: number;
  contentType: string;
  storageId: string;
  at: string;
  downloadUrl?: string;
};

export type CheckpointResponse = {
  bookId?: string;
  workspaceId?: string;
  revision: number;
  committedAt: string | null;
  message: string | null;
  by: string | null;
  jobId: string | null;
  files: Record<string, CheckpointFileEntry>;
  /** Optional map of sha256 or path -> signed download URL. */
  downloadUrls?: Record<string, string>;
  /** The layout engine the server builds with; local previews use the same one. */
  engine?: { matenadar?: MatenadarEngineInfo | null } | null;
  /** The book's rooms in Aldus. */
  links?: Partial<BookLinks> | null;
};

export type MatenadarEngineInfo = {
  revision: string;
  url: string;
  sha256?: string;
};

export type BookLinks = {
  book: string;
  write: string;
  pages: string;
  pictures: string;
  cover: string;
  listing: string;
  publish: string;
};

/** The book's room links, from the checkpoint answer when given, else built from the book id. */
export function bookLinksFor(apiUrl: string, bookId: string, given?: Partial<BookLinks> | null): BookLinks {
  const base = `${normalizeApiUrl(apiUrl)}/books/${encodeURIComponent(bookId)}`;
  const pick = (key: keyof BookLinks, fallback: string) =>
    typeof given?.[key] === "string" && given[key] ? (given[key] as string) : fallback;
  return {
    book: pick("book", base),
    write: pick("write", `${base}/write`),
    pages: pick("pages", `${base}/pages`),
    pictures: pick("pictures", `${base}/pictures`),
    cover: pick("cover", `${base}/cover`),
    listing: pick("listing", `${base}/listing`),
    publish: pick("publish", `${base}/publish`),
  };
}

export type UploadUrlRequestFile = {
  path: string;
  sha256: string;
  bytes: number;
  contentType: string;
};

export type UploadTarget =
  | { held: string }
  | { method: "PUT"; url: string; storageId: string; headers?: Record<string, string> }
  | { method: "PARTS"; url: string; storageId: string; partBytes: number; headers?: Record<string, string> }
  | { method: "POST"; url: string; storageId?: string; headers?: Record<string, string> };

export type UploadUrlEntry = {
  path: string;
  sha256: string;
  storageId: string;
  /** True when the CAS already stores this SHA-256 and no upload is required. */
  present?: boolean;
  target?: UploadTarget;
  /** Convenience flat fields when server returns direct signed URL without nested `target`. */
  method?: "PUT" | "PARTS" | "POST";
  url?: string;
  headers?: Record<string, string>;
  partBytes?: number;
};

export type UploadUrlsResponse = {
  uploads: UploadUrlEntry[];
};

export type CommitCheckpointFile = {
  path: string;
  sha256: string;
  bytes: number;
  contentType: string;
  storageId: string;
};

export type CommitCheckpointInput = {
  baseRevision: number;
  put: CommitCheckpointFile[];
  deleted?: string[];
  requiredRefs?: string[];
  message?: string;
  jobId?: string;
};

/** A part of the book a push recorded, at the path the book keeps it. */
export type RecordedPart = { path: string; key: string; label: string; version: number | null; at: string | null };

export type CommitCheckpointSuccess = {
  ok: true;
  revision: number;
  committedAt: string;
  put: number;
  deleted: number;
  fileCount: number;
  /** Files Aldus has newer than this copy (changed in Aldus, or recorded at another path): pull them. */
  changedSince?: string[];
  /** The book's parts the push recorded. */
  recorded?: RecordedPart[];
  /** Part files the push deleted, which stay in the book (a part is removed in Aldus). */
  keptParts?: string[];
  /** What to know, in plain words; never a reason the push failed. */
  warnings?: string[];
  /** The engine Aldus lays pages out with now (servers since 7 Dec): local builds use it from then on. */
  engine?: { matenadar?: MatenadarEngineInfo | null } | null;
};

export type CommitCheckpointConflict = {
  ok: false;
  conflict: true;
  currentRevision: number;
  committedAt: string | null;
  /** The files changed in Aldus since this copy was pulled, which the push also changed. */
  conflicts?: { path: string; key: string | null; label: string | null }[];
  files?: Record<string, CheckpointFileEntry>;
  message: string;
};

export type CommitCheckpointIncomplete = {
  ok: false;
  incomplete: true;
  missingRefs: string[];
  message: string;
};

export type CommitCheckpointResult =
  | CommitCheckpointSuccess
  | CommitCheckpointConflict
  | CommitCheckpointIncomplete;

export type BuildKind = "print" | "ebook" | "cover" | "all";
export type BuildState = "queued" | "working" | "done" | "failed";

export type BuildStarted = {
  ok: true;
  buildId: string;
  state: "queued" | "working";
  statusUrl?: string;
  bookUrl?: string;
};

export type BuildFile = {
  kind: string;
  label: string;
  url: string;
  bytes: number;
  pages?: number;
  sha256?: string;
};

export type BuildStatus = {
  ok: boolean;
  buildId: string;
  state: BuildState;
  files: BuildFile[];
  warnings: string[];
  message?: string;
  bookUrl?: string;
};

export type CliMe = {
  ok: true;
  user: { id: string; name: string | null; email: string | null };
  workspaceId: string;
  isAdmin?: boolean;
  scopes?: string[];
  expiresAt?: string | null;
  bookId?: string | null;
};

/** A face Aldus has of a family asked for (`GET /api/cli/fonts`): its type library's, or one of the author's own (`own`). */
export type CliFontFace = { family: string; sha256: string; url: string; bytes?: number; own?: boolean };

/** What Aldus answers `aldus runner`'s hello: who it serves, what to run, and how often to speak. */
export type RunnerHello = {
  ok: true;
  runnerId: string;
  workspaceId: string;
  bundle: { sha256: string; bytes: number; url: string };
  engine: { revision: string; url: string; sha256?: string };
  commands: string[];
  pollWaitMs: number;
  beatEveryMs: number;
  idleExitMs: number;
};

/** One piece of Aldus's heavy work, for the local machine server to carry out. */
export type RunnerCall = { id: string; command: string; input: unknown; timeoutMs?: number };

export type RunnerWrite = { key: string; bytes: number; contentType: string };
export type RunnerFilesAsk = { read?: string[]; head?: string[]; write?: RunnerWrite[] };
export type RunnerFilesAnswer = {
  read?: Record<string, string | null>;
  head?: Record<string, boolean>;
  write?: { key: string; present?: boolean; target?: UploadTarget | null }[];
};

/** Where the API client gets its bearer token, and how it refreshes it on a 401. */
export type TokenProvider = {
  token(): Promise<string | null>;
  refresh(): Promise<string | null>;
};

export type BlobUploadSource = Uint8Array | ArrayBuffer | { filePath: string; bytes?: number };

export type UploadBlobOptions = {
  method?: "PUT" | "PARTS" | "POST";
  headers?: Record<string, string>;
  partBytes?: number;
  storageId?: string;
  signal?: AbortSignal;
};

export type AldusApiClientOptions = {
  apiUrl: string;
  token?: string | null;
  /** Refreshing tokens (a signed-in `aldus login`); wins over `token`. */
  auth?: TokenProvider | null;
  fetch?: typeof fetch;
};

export class AldusApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(message: string, status: number, body?: unknown) {
    super(message);
    this.name = "AldusApiError";
    this.status = status;
    this.body = body;
  }
}

export class IntegrityError extends Error {
  readonly expectedSha256: string;
  readonly actualSha256: string;

  constructor(message: string, expectedSha256: string, actualSha256: string) {
    super(message);
    this.name = "IntegrityError";
    this.expectedSha256 = expectedSha256;
    this.actualSha256 = actualSha256;
  }
}

function appendQuery(baseUrl: string, key: string, value: string): string {
  const sep = baseUrl.includes("?") ? "&" : "?";
  return `${baseUrl}${sep}${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
}

async function readChunk(
  source: BlobUploadSource,
  offset: number,
  length: number,
): Promise<Uint8Array> {
  if (source instanceof Uint8Array) {
    return source.subarray(offset, offset + length);
  }
  if (source instanceof ArrayBuffer) {
    return new Uint8Array(source, offset, Math.min(length, source.byteLength - offset));
  }

  const handle = await open(source.filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(length);
    let totalRead = 0;
    while (totalRead < length) {
      const { bytesRead } = await handle.read(buf, totalRead, length - totalRead, offset + totalRead);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }
    return new Uint8Array(buf.buffer, buf.byteOffset, totalRead);
  } finally {
    await handle.close();
  }
}

async function sourceLength(source: BlobUploadSource): Promise<number> {
  if (source instanceof Uint8Array) return source.byteLength;
  if (source instanceof ArrayBuffer) return source.byteLength;
  if (typeof source.bytes === "number") return source.bytes;
  const info = await stat(source.filePath);
  return info.size;
}

async function readAllBytes(source: BlobUploadSource): Promise<Uint8Array> {
  if (source instanceof Uint8Array) return source;
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  const total = await sourceLength(source);
  return readChunk(source, 0, total);
}

/** Normalizes an UploadUrlEntry into a concrete UploadTarget. */
export function resolveUploadTarget(entry: UploadUrlEntry): UploadTarget {
  if (entry.target) return entry.target;
  if (entry.present) return { held: entry.storageId || `r2:${entry.sha256}` };
  if (!entry.url) return { held: entry.storageId || `r2:${entry.sha256}` };

  const method = entry.method ?? "PUT";
  if (method === "PARTS") {
    return {
      method: "PARTS",
      url: entry.url,
      storageId: entry.storageId || `r2:${entry.sha256}`,
      partBytes: entry.partBytes ?? DEFAULT_PART_BYTES,
      headers: entry.headers,
    };
  }
  if (method === "POST") {
    return {
      method: "POST",
      url: entry.url,
      storageId: entry.storageId,
      headers: entry.headers,
    };
  }
  return {
    method: "PUT",
    url: entry.url,
    storageId: entry.storageId || `r2:${entry.sha256}`,
    headers: entry.headers,
  };
}

/** Resolves a download URL for a checkpoint file entry from either inline or map form. */
export function downloadUrlForEntry(
  checkpoint: CheckpointResponse,
  entry: CheckpointFileEntry,
): string | null {
  return (
    entry.downloadUrl ??
    checkpoint.downloadUrls?.[entry.sha256] ??
    checkpoint.downloadUrls?.[entry.path] ??
    null
  );
}

export class AldusApiClient {
  readonly apiUrl: string;
  private readonly token: string | null;
  private readonly auth: TokenProvider | null;
  private readonly fetchImpl: typeof fetch;

  constructor(options: AldusApiClientOptions) {
    this.apiUrl = normalizeApiUrl(options.apiUrl);
    this.token = options.token?.trim() || null;
    this.auth = options.auth ?? null;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  private headers(token: string | null, extra: Record<string, string> = {}): Record<string, string> {
    const out: Record<string, string> = {
      "user-agent": CLI_USER_AGENT,
      accept: "application/json",
      ...extra,
    };
    if (token) {
      out.authorization = `Bearer ${token}`;
    }
    return out;
  }

  private async requestJson<T>(
    endpointPath: string,
    init: { method?: string; body?: unknown; okStatuses?: number[]; signal?: AbortSignal } = {},
  ): Promise<{ status: number; data: T }> {
    const url = `${this.apiUrl}${endpointPath}`;
    const hasBody = init.body !== undefined;
    const send = (token: string | null) =>
      this.fetchImpl(url, {
        method: init.method ?? "GET",
        headers: this.headers(token, hasBody ? { "content-type": "application/json" } : {}),
        body: hasBody ? JSON.stringify(init.body) : undefined,
        ...(init.signal ? { signal: init.signal } : {}),
      });

    let response = await send(this.auth ? await this.auth.token() : this.token);
    if (response.status === 401 && this.auth) {
      // The sign-in may have ended early: refresh once and try again.
      const fresh = await this.auth.refresh();
      if (fresh) {
        await response.text().catch(() => "");
        response = await send(fresh);
      }
    }

    const text = await response.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    const allowed = init.okStatuses ?? [];
    if (!response.ok && !allowed.includes(response.status)) {
      const serverMsg =
        parsed && typeof parsed === "object" && "message" in parsed && typeof (parsed as { message: unknown }).message === "string"
          ? (parsed as { message: string }).message
          : parsed && typeof parsed === "object" && "error" in parsed && typeof (parsed as { error: unknown }).error === "string"
            ? (parsed as { error: string }).error
            : `Aldus API request failed (${response.status} ${response.statusText}) for ${init.method ?? "GET"} ${endpointPath}`;
      throw new AldusApiError(serverMsg, response.status, parsed);
    }

    return { status: response.status, data: parsed as T };
  }

  /** Fetches the current committed checkpoint revision, file manifest, and signed download URLs. */
  async getCheckpoint(bookId: string): Promise<CheckpointResponse> {
    const { data } = await this.requestJson<CheckpointResponse>(
      `/api/books/${encodeURIComponent(bookId)}/checkpoint`,
    );
    return data;
  }

  /** Requests signed R2 PUT / multipart PARTS upload URLs for blobs not yet held in CAS. */
  async getUploadUrls(
    bookId: string,
    files: UploadUrlRequestFile[],
  ): Promise<UploadUrlsResponse> {
    const { data } = await this.requestJson<UploadUrlsResponse>(
      `/api/books/${encodeURIComponent(bookId)}/checkpoint/upload-urls`,
      {
        method: "POST",
        body: { files, parts: true },
      },
    );
    return data;
  }

  /**
   * Uploads a blob to R2 via single PUT or streaming multipart PARTS (for >95 MiB or `method: "PARTS"`).
   * Returns the resolved `storageId` when known.
   */
  async uploadBlob(
    targetOrUrl: string | UploadTarget,
    source: BlobUploadSource,
    contentType: string,
    options: UploadBlobOptions = {},
  ): Promise<string | undefined> {
    if (typeof targetOrUrl !== "string" && "held" in targetOrUrl) {
      return targetOrUrl.held;
    }

    const totalBytes = await sourceLength(source);
    const target: Exclude<UploadTarget, { held: string }> =
      typeof targetOrUrl === "string"
        ? {
            method:
              options.method ??
              (totalBytes > MULTIPART_THRESHOLD_BYTES ? "PARTS" : "PUT"),
            url: targetOrUrl,
            storageId: options.storageId ?? "",
            partBytes: options.partBytes ?? DEFAULT_PART_BYTES,
            headers: options.headers,
          }
        : targetOrUrl;

    if (target.method === "PARTS") {
      const partBytes = target.partBytes || DEFAULT_PART_BYTES;
      await this.uploadMultipart(target.url, source, totalBytes, partBytes, target.headers, options.signal);
      return target.storageId || undefined;
    }

    const bytes = await readAllBytes(source);
    const body = new Uint8Array(bytes.byteLength);
    body.set(bytes);

    const headers: Record<string, string> = {
      "content-type": contentType,
      ...(target.headers ?? {}),
    };

    const response = await this.fetchImpl(target.url, {
      method: target.method,
      headers,
      body,
      ...(options.signal ? { signal: options.signal } : {}),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new AldusApiError(
        `Blob upload failed (${response.status})${text ? `: ${text.slice(0, 200)}` : ""}`,
        response.status,
      );
    }

    if (target.method === "POST") {
      const json = (await response.json().catch(() => null)) as { storageId?: string } | null;
      return json?.storageId ?? (target.storageId || undefined);
    }

    return target.storageId || undefined;
  }

  private async uploadMultipart(
    url: string,
    source: BlobUploadSource,
    totalBytes: number,
    partBytes: number,
    headers?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<void> {
    const startRes = await this.fetchImpl(url, {
      method: "POST",
      headers,
      ...(signal ? { signal } : {}),
    });
    const startJson = (await startRes.json().catch(() => null)) as { uploadId?: string; held?: boolean } | null;

    if (!startRes.ok || !startJson) {
      throw new AldusApiError(`Multipart upload start failed (${startRes.status}).`, startRes.status, startJson);
    }
    if (startJson.held) return;
    if (!startJson.uploadId) {
      throw new AldusApiError("Multipart upload start response did not include an uploadId.", startRes.status, startJson);
    }

    const uploadUrl = appendQuery(url, "u", startJson.uploadId);
    const partCount = Math.max(1, Math.ceil(totalBytes / partBytes));
    const uploadedParts: { partNumber: number; etag: string }[] = [];
    let nextPart = 1;

    const sendPart = async (partNumber: number): Promise<void> => {
      const offset = (partNumber - 1) * partBytes;
      const length = Math.min(partBytes, Math.max(0, totalBytes - offset));
      const chunk = await readChunk(source, offset, length);
      const payload = new Uint8Array(chunk.byteLength);
      payload.set(chunk);

      for (let attempt = 1; attempt <= PART_MAX_ATTEMPTS; attempt += 1) {
        const partUrl = appendQuery(uploadUrl, "p", String(partNumber));
        try {
          const res = await this.fetchImpl(partUrl, {
            method: "PUT",
            headers,
            body: payload,
            ...(signal ? { signal } : {}),
          });
          const body = res.ok ? ((await res.json().catch(() => null)) as { etag?: string } | null) : null;
          const etag = body?.etag ?? res.headers.get("etag") ?? undefined;
          if (res.ok && etag) {
            uploadedParts.push({ partNumber, etag });
            return;
          }
          if (attempt >= PART_MAX_ATTEMPTS) {
            throw new AldusApiError(`Multipart part ${partNumber} failed (${res.status}).`, res.status, body);
          }
        } catch (error) {
          if (signal?.aborted || attempt >= PART_MAX_ATTEMPTS) throw error;
        }
      }
    };

    try {
      await Promise.all(
        Array.from({ length: Math.min(PARTS_CONCURRENCY, partCount) }, async () => {
          while (nextPart <= partCount) {
            const part = nextPart++;
            await sendPart(part);
          }
        }),
      );

      uploadedParts.sort((a, b) => a.partNumber - b.partNumber);
      const completeRes = await this.fetchImpl(uploadUrl, {
        method: "POST",
        headers: { "content-type": "application/json", ...(headers ?? {}) },
        body: JSON.stringify({ parts: uploadedParts }),
        ...(signal ? { signal } : {}),
      });

      if (!completeRes.ok) {
        throw new AldusApiError(`Multipart upload completion failed (${completeRes.status}).`, completeRes.status);
      }
    } catch (error) {
      await this.fetchImpl(uploadUrl, { method: "DELETE", headers }).catch(() => undefined);
      throw error;
    }
  }

  /** Downloads a blob and optionally verifies its SHA-256 digest before returning bytes. */
  async downloadBlob(url: string, expectedSha256?: string): Promise<Uint8Array> {
    const response = await this.fetchImpl(url, {
      method: "GET",
      headers: { "user-agent": CLI_USER_AGENT },
    });

    if (!response.ok) {
      throw new AldusApiError(`Blob download failed (${response.status}) for ${url}.`, response.status);
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    if (expectedSha256) {
      const actual = sha256Hex(bytes);
      if (actual !== expectedSha256) {
        throw new IntegrityError(
          `SHA-256 mismatch downloading blob: expected ${expectedSha256}, got ${actual}.`,
          expectedSha256,
          actual,
        );
      }
    }

    return bytes;
  }

  /**
   * Atomically commits a BookObject checkpoint revision.
   * Handles conflict (stale baseRevision) and incomplete (missing requiredRefs) responses cleanly.
   */
  async commitCheckpoint(
    bookId: string,
    input: CommitCheckpointInput,
  ): Promise<CommitCheckpointResult> {
    const { data } = await this.requestJson<CommitCheckpointResult>(
      `/api/books/${encodeURIComponent(bookId)}/checkpoint/commit`,
      {
        method: "POST",
        body: input,
        okStatuses: [409, 422],
      },
    );

    if (data && typeof data === "object" && "conflict" in data && data.conflict) {
      return {
        ...data,
        ok: false,
        conflict: true,
        message:
          data.message ||
          `Checkpoint conflict: local base revision ${input.baseRevision} is behind server revision ${data.currentRevision}. Run \`aldus pull\` first.`,
      };
    }

    if (data && typeof data === "object" && "incomplete" in data && data.incomplete) {
      return {
        ...data,
        ok: false,
        incomplete: true,
        message:
          data.message ||
          `Checkpoint refused: missing referenced file(s): ${(data.missingRefs ?? []).join(", ")}.`,
      };
    }

    return data;
  }

  /** Who the CLI is signed in as (`GET /api/cli/me`). */
  async getMe(): Promise<CliMe> {
    const { data } = await this.requestJson<CliMe>("/api/cli/me");
    return data;
  }

  /**
   * The faces Aldus has of these families (at most 40 a call): its type library's and the
   * author's own fonts, each with a short-lived link to its file (`GET /api/cli/fonts`). With
   * a book, the own fonts are its workspace's, as its pages are laid out with them.
   */
  async getFonts(families: readonly string[], bookId?: string | null, signal?: AbortSignal): Promise<CliFontFace[]> {
    const query = new URLSearchParams({ families: families.join(",") });
    if (bookId) query.set("book", bookId);
    const { data } = await this.requestJson<{ faces?: unknown } | null>(`/api/cli/fonts?${query.toString()}`, { signal: signal ?? AbortSignal.timeout(15_000) });
    // Anything but the route's own answer (a page from something in between) is no answer: never "Aldus has none".
    if (!data || typeof data !== "object" || !Array.isArray(data.faces)) throw new AldusApiError("Aldus did not answer with its fonts.", 502, data);
    return data.faces as CliFontFace[];
  }

  private async runnerPost<T>(route: string, body: unknown, init: { okStatuses?: number[]; signal?: AbortSignal } = {}): Promise<T> {
    const { data } = await this.requestJson<T>(`/api/cli/runner/${route}`, { method: "POST", body, ...init });
    return data;
  }

  /** `aldus runner` says it is here (`POST /api/cli/runner/hello`). */
  runnerHello(input: { name: string; version: string; platform: string; node: string }, signal?: AbortSignal): Promise<RunnerHello> {
    return this.runnerPost<RunnerHello>("hello", input, { signal });
  }

  /** Waits for the next call (a long poll; `call` is null when none came). */
  runnerNext(runnerId: string, signal?: AbortSignal): Promise<{ ok: true; call: RunnerCall | null }> {
    return this.runnerPost("next", { runnerId }, { signal });
  }

  /** A sign of life while a call is carried out; `cancel` says the caller gave up. */
  runnerBeat(runnerId: string, callId: string | null, signal?: AbortSignal): Promise<{ ok: true; cancel?: boolean }> {
    return this.runnerPost("beat", { runnerId, callId }, { signal });
  }

  /** Sends a call's answer; true when Aldus took it (false when the call was already cancelled or answered). */
  async runnerResult(runnerId: string, callId: string, status: number, body: Record<string, unknown>): Promise<boolean> {
    const { status: answered } = await this.requestJson<unknown>("/api/cli/runner/result", {
      method: "POST",
      body: { runnerId, callId, status, body },
      okStatuses: [409],
    });
    return answered !== 409;
  }

  /** The link desk: signed links to read, whether files exist, and where to upload. */
  runnerFiles(runnerId: string, ask: RunnerFilesAsk, signal?: AbortSignal): Promise<RunnerFilesAnswer> {
    return this.runnerPost<RunnerFilesAnswer>("files", { runnerId, ...ask }, { signal });
  }

  /** Ends the runner now. */
  async runnerBye(runnerId: string, signal?: AbortSignal): Promise<void> {
    await this.runnerPost("bye", { runnerId }, { signal });
  }

  /** Asks Aldus to make the book's files from a pushed revision (`POST /api/books/{id}/builds`, 202). */
  async startBuild(bookId: string, input: { kind: BuildKind; revision?: number }): Promise<BuildStarted> {
    const { data } = await this.requestJson<BuildStarted>(`/api/books/${encodeURIComponent(bookId)}/builds`, {
      method: "POST",
      body: input,
    });
    return data;
  }

  /** Follows one build (`GET /api/books/{id}/builds/{buildId}`). */
  async getBuild(bookId: string, buildId: string): Promise<BuildStatus> {
    const { data } = await this.requestJson<BuildStatus>(
      `/api/books/${encodeURIComponent(bookId)}/builds/${encodeURIComponent(buildId)}`,
    );
    return {
      ...data,
      files: Array.isArray(data?.files) ? data.files : [],
      warnings: Array.isArray(data?.warnings) ? data.warnings : [],
    };
  }
}

export function createApiClient(options: AldusApiClientOptions): AldusApiClient {
  return new AldusApiClient(options);
}
