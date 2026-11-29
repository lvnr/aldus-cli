import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const DEFAULT_API_URL = "https://askaldus.com";

/**
 * What `aldus login` keeps in `~/.aldus/credentials.json` (mode 0600).
 * `token` is the access token; the sign-in fields let the CLI refresh it
 * and revoke it on `aldus logout`.
 */
export type Credentials = {
  apiUrl: string;
  token: string;
  expiresAt: string | null;
  refreshToken?: string | null;
  clientId?: string | null;
  issuer?: string | null;
  tokenEndpoint?: string | null;
  revocationEndpoint?: string | null;
  scope?: string | null;
};

export type ResolvedAuth = {
  apiUrl: string;
  token: string | null;
  expiresAt: string | null;
  source: "env" | "file" | "none";
  expired: boolean;
  /** True when the stored sign-in can be refreshed without signing in again. */
  refreshable: boolean;
  credentials: Credentials | null;
};

export type AuthPathOptions = {
  filePath?: string;
  env?: NodeJS.ProcessEnv;
};

/** Returns `~/.aldus` (or `$ALDUS_HOME` when overridden for isolation/tests). */
export function aldusHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.ALDUS_HOME?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), ".aldus");
}

/** Returns `~/.aldus/credentials.json` (or explicit override path). */
export function credentialsPath(options: AuthPathOptions = {}): string {
  if (options.filePath) return path.resolve(options.filePath);
  return path.join(aldusHomeDir(options.env), "credentials.json");
}

/** Returns `~/.aldus/client.json`, where the CLI's registered sign-in client is kept. */
export function clientRegistrationPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(aldusHomeDir(env), "client.json");
}

/** Normalizes API base URL by trimming whitespace and trailing slashes. */
export function normalizeApiUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

/** Writes a small JSON file atomically with mode 0600 inside a 0700 directory. */
export async function writePrivateJson(target: string, value: unknown): Promise<void> {
  const dir = path.dirname(target);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(tmp, 0o600).catch(() => undefined);
  await rename(tmp, target);
  await chmod(target, 0o600).catch(() => undefined);
}

async function readJsonObject(target: string): Promise<Record<string, unknown> | null> {
  let raw: string;
  try {
    raw = await readFile(target, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const str = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);

/** Saves CLI credentials to `~/.aldus/credentials.json` with restrictive permissions (0600). */
export async function saveCredentials(
  creds: Omit<Credentials, "expiresAt"> & { expiresAt?: string | null },
  options: AuthPathOptions = {},
): Promise<string> {
  const target = credentialsPath(options);
  const payload: Credentials = {
    apiUrl: normalizeApiUrl(creds.apiUrl),
    token: creds.token.trim(),
    expiresAt: creds.expiresAt ?? null,
    ...(creds.refreshToken ? { refreshToken: creds.refreshToken } : {}),
    ...(creds.clientId ? { clientId: creds.clientId } : {}),
    ...(creds.issuer ? { issuer: creds.issuer } : {}),
    ...(creds.tokenEndpoint ? { tokenEndpoint: creds.tokenEndpoint } : {}),
    ...(creds.revocationEndpoint ? { revocationEndpoint: creds.revocationEndpoint } : {}),
    ...(creds.scope ? { scope: creds.scope } : {}),
  };

  await writePrivateJson(target, payload);
  return target;
}

/** Loads credentials from `~/.aldus/credentials.json`, returning null if missing or unreadable. */
export async function loadCredentials(options: AuthPathOptions = {}): Promise<Credentials | null> {
  const obj = await readJsonObject(credentialsPath(options));
  if (!obj) return null;
  const token = str(obj.token);
  if (!token) return null;

  const creds: Credentials = {
    apiUrl: str(obj.apiUrl) ? normalizeApiUrl(str(obj.apiUrl)!) : DEFAULT_API_URL,
    token,
    expiresAt: str(obj.expiresAt),
  };
  for (const key of ["refreshToken", "clientId", "issuer", "tokenEndpoint", "revocationEndpoint", "scope"] as const) {
    const value = str(obj[key]);
    if (value) creds[key] = value;
  }
  return creds;
}

/** Removes the stored credentials file if present. */
export async function clearCredentials(options: AuthPathOptions = {}): Promise<void> {
  await rm(credentialsPath(options), { force: true });
}

/** The sign-in client the CLI registered once (dynamic client registration), per sign-in server. */
export type ClientRegistration = {
  issuer: string;
  clientId: string;
  redirectUri: string;
  registeredAt: string;
};

export async function loadClientRegistration(
  issuer: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ClientRegistration | null> {
  const obj = await readJsonObject(clientRegistrationPath(env));
  const entry = obj?.[issuer];
  if (!entry || typeof entry !== "object") return null;
  const record = entry as Record<string, unknown>;
  const clientId = str(record.clientId);
  const redirectUri = str(record.redirectUri);
  if (!clientId || !redirectUri) return null;
  return { issuer, clientId, redirectUri, registeredAt: str(record.registeredAt) ?? "" };
}

export async function saveClientRegistration(
  registration: ClientRegistration,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const target = clientRegistrationPath(env);
  const existing = (await readJsonObject(target)) ?? {};
  existing[registration.issuer] = {
    clientId: registration.clientId,
    redirectUri: registration.redirectUri,
    registeredAt: registration.registeredAt,
  };
  await writePrivateJson(target, existing);
}

/**
 * Resolves active auth token and API URL.
 * Priority: `ALDUS_TOKEN` env var (CI) -> `~/.aldus/credentials.json` -> unauthenticated.
 */
export async function resolveAuth(
  options: AuthPathOptions & { apiUrl?: string; now?: Date } = {},
): Promise<ResolvedAuth> {
  const env = options.env ?? process.env;
  const fileCreds = await loadCredentials(options);
  const envToken = env.ALDUS_TOKEN?.trim() || null;
  const envApiUrl = env.ALDUS_API_URL?.trim() || null;

  const apiUrl = normalizeApiUrl(
    options.apiUrl?.trim() || envApiUrl || fileCreds?.apiUrl || DEFAULT_API_URL,
  );

  if (envToken) {
    return {
      apiUrl,
      token: envToken,
      expiresAt: null,
      source: "env",
      expired: false,
      refreshable: false,
      credentials: null,
    };
  }

  if (fileCreds) {
    const nowMs = (options.now ?? new Date()).getTime();
    const expMs = fileCreds.expiresAt ? Date.parse(fileCreds.expiresAt) : Number.NaN;
    const expired = Number.isFinite(expMs) && expMs <= nowMs;
    return {
      apiUrl,
      token: fileCreds.token,
      expiresAt: fileCreds.expiresAt,
      source: "file",
      expired,
      refreshable: Boolean(fileCreds.refreshToken && fileCreds.clientId && fileCreds.tokenEndpoint),
      credentials: fileCreds,
    };
  }

  return {
    apiUrl,
    token: null,
    expiresAt: null,
    source: "none",
    expired: false,
    refreshable: false,
    credentials: null,
  };
}
