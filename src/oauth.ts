import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import {
  type ClientRegistration,
  type Credentials,
  loadClientRegistration,
  loadCredentials,
  normalizeApiUrl,
  saveClientRegistration,
  saveCredentials,
} from "./auth.js";
import { CLI_USER_AGENT } from "./version.js";

/*
 * Signing in to Aldus from the terminal, with no token to copy:
 * Aldus's OAuth server (its metadata at <api>/.well-known/oauth-authorization-server)
 * with a public client registered once, authorization code + PKCE on a
 * loopback listener, the device code grant as the fallback, refresh tokens
 * and revocation.
 */

export const CLI_SCOPES = "openid profile email offline_access";
export const CLIENT_NAME = "Aldus CLI";
export const DEVICE_CODE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
/**
 * Aldus's own CLI client at the sign-ins it knows: registered once by Aldus as
 * a public client (PKCE, any loopback port, sign-in with a code), so the
 * consent screen shows a known app and `--device` works. Any other sign-in
 * gets a client registered on the fly (RFC 7591).
 */
export const KNOWN_CLIENTS: Readonly<Record<string, string>> = {
  "https://clerk.askaldus.com": "56Vkhz6Vhoi5ktDF",
};

/** Aldus's own CLI client at this sign-in, when it has one. */
export function knownClient(issuer: string, redirectUri: string): ClientRegistration | null {
  const clientId = KNOWN_CLIENTS[issuer.replace(/\/+$/, "")];
  return clientId ? { issuer, clientId, redirectUri, registeredAt: "built-in" } : null;
}
/** Refresh this long before the access token's end. */
export const REFRESH_EARLY_MS = 60_000;

export type AuthorizationServerMetadata = {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  revocation_endpoint?: string;
  device_authorization_endpoint?: string;
  scopes_supported?: string[];
  grant_types_supported?: string[];
  code_challenge_methods_supported?: string[];
};

export type TokenResponse = {
  access_token: string;
  token_type?: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
  id_token?: string;
};

export class OAuthError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "OAuthError";
    this.code = code;
  }
}

type Fetch = typeof fetch;

function base64Url(bytes: Buffer): string {
  return bytes.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A PKCE verifier and its S256 challenge (RFC 7636). */
export function createPkce(): { verifier: string; challenge: string } {
  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

export function randomState(): string {
  return base64Url(randomBytes(16));
}

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  const text = await response.text().catch(() => "");
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Reads Aldus's sign-in metadata from `<api>/.well-known/oauth-authorization-server`. */
export async function discoverAuthorizationServer(apiUrl: string, fetchImpl: Fetch = fetch): Promise<AuthorizationServerMetadata> {
  const url = `${normalizeApiUrl(apiUrl)}/.well-known/oauth-authorization-server`;
  let response: Response;
  try {
    response = await fetchImpl(url, { headers: { accept: "application/json", "user-agent": CLI_USER_AGENT } });
  } catch (error) {
    throw new OAuthError("unreachable", `Could not reach Aldus at ${normalizeApiUrl(apiUrl)} (${error instanceof Error ? error.message : String(error)}).`);
  }
  const body = await readJson(response);
  if (!response.ok || !body || typeof body.token_endpoint !== "string" || typeof body.authorization_endpoint !== "string") {
    throw new OAuthError("discovery_failed", `Aldus's sign-in is not available right now (${response.status}). Try again in a minute.`);
  }
  return body as unknown as AuthorizationServerMetadata;
}

function form(values: Record<string, string | undefined>): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) params.set(key, value);
  }
  return params;
}

async function postForm(fetchImpl: Fetch, url: string, values: Record<string, string | undefined>) {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
      "user-agent": CLI_USER_AGENT,
    },
    body: form(values).toString(),
  });
  return { response, body: await readJson(response) };
}

function oauthFailure(body: Record<string, unknown> | null, status: number, fallback: string): OAuthError {
  const code = typeof body?.error === "string" ? body.error : `http_${status}`;
  const detail = typeof body?.error_description === "string" ? body.error_description : null;
  return new OAuthError(code, detail ? `${fallback}: ${detail}` : `${fallback} (${code}).`);
}

/** Registers the CLI as a public client (RFC 7591), once per sign-in server and loopback port. */
export async function registerClient(
  meta: AuthorizationServerMetadata,
  redirectUri: string,
  fetchImpl: Fetch = fetch,
): Promise<{ clientId: string }> {
  if (!meta.registration_endpoint) {
    throw new OAuthError("registration_unsupported", "Aldus's sign-in does not accept new apps right now.");
  }

  const attempt = async (grantTypes: string[]) => {
    const response = await fetchImpl(meta.registration_endpoint!, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", "user-agent": CLI_USER_AGENT },
      body: JSON.stringify({
        client_name: CLIENT_NAME,
        redirect_uris: [redirectUri],
        grant_types: grantTypes,
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: CLI_SCOPES,
      }),
    });
    return { response, body: await readJson(response) };
  };

  const withDevice = meta.device_authorization_endpoint
    ? ["authorization_code", "refresh_token", DEVICE_CODE_GRANT]
    : ["authorization_code", "refresh_token"];
  let { response, body } = await attempt(withDevice);

  // A sign-in that won't register the device grant still takes the browser one.
  if (!response.ok && withDevice.length === 3) {
    ({ response, body } = await attempt(["authorization_code", "refresh_token"]));
  }

  if (!response.ok || typeof body?.client_id !== "string") {
    throw oauthFailure(body, response.status, "Could not register the Aldus CLI with the sign-in");
  }
  return { clientId: body.client_id };
}

/** The CLI's registered client for this sign-in, registering it when there is none for this redirect. */
export async function ensureClient(
  meta: AuthorizationServerMetadata,
  redirectUri: string,
  options: { env?: NodeJS.ProcessEnv; fetch?: Fetch; now?: Date } = {},
): Promise<ClientRegistration> {
  const builtIn = knownClient(meta.issuer, redirectUri);
  if (builtIn) return builtIn;

  const existing = await loadClientRegistration(meta.issuer, options.env);
  if (existing && existing.redirectUri === redirectUri) return existing;

  const { clientId } = await registerClient(meta, redirectUri, options.fetch);
  const registration: ClientRegistration = {
    issuer: meta.issuer,
    clientId,
    redirectUri,
    registeredAt: (options.now ?? new Date()).toISOString(),
  };
  await saveClientRegistration(registration, options.env);
  return registration;
}

export function loopbackRedirectUri(port: number): string {
  return `http://127.0.0.1:${port}/callback`;
}

function portOf(redirectUri: string): number | null {
  try {
    const url = new URL(redirectUri);
    return url.hostname === "127.0.0.1" && url.port ? Number(url.port) : null;
  } catch {
    return null;
  }
}

const DONE_PAGE = (ok: boolean, text: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Aldus</title><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="font:16px/1.5 system-ui,sans-serif;background:#f7f4ee;color:#1d1b19;display:grid;place-items:center;min-height:100vh;margin:0"><main style="text-align:center;padding:24px"><h1 style="font-size:22px;margin:0 0 8px">${ok ? "You're signed in to Aldus" : "Sign-in didn't finish"}</h1><p style="margin:0;color:#5c574f">${text}</p></main></body></html>`;

export type LoopbackListener = {
  port: number;
  redirectUri: string;
  /** Resolves with the authorization code once the browser comes back with the expected state. */
  waitForCode(state: string, options: { issuer?: string; timeoutMs: number }): Promise<string>;
  close(): Promise<void>;
};

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve((server.address() as AddressInfo).port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

/** Opens a loopback listener on 127.0.0.1, on `preferredPort` when it's free, else on any free port. */
export async function startLoopbackListener(preferredPort?: number | null): Promise<LoopbackListener> {
  let pending: { state: string; issuer?: string; resolve: (code: string) => void; reject: (error: Error) => void } | null = null;

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/callback") {
      res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
      return;
    }

    const reply = (status: number, ok: boolean, text: string) => {
      res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(DONE_PAGE(ok, text));
    };

    if (!pending || url.searchParams.get("state") !== pending.state) {
      reply(400, false, "This sign-in link is out of date. Run the sign-in again from your terminal.");
      return;
    }

    const current = pending;
    const error = url.searchParams.get("error");
    const iss = url.searchParams.get("iss");
    const code = url.searchParams.get("code");

    if (error) {
      reply(400, false, "You can close this tab and try again from your terminal.");
      pending = null;
      current.reject(new OAuthError(error, error === "access_denied" ? "Sign-in was cancelled." : `Sign-in failed (${error}).`));
      return;
    }
    if (iss && current.issuer && iss !== current.issuer) {
      reply(400, false, "This answer came from an unexpected sign-in server.");
      pending = null;
      current.reject(new OAuthError("issuer_mismatch", "The sign-in answer came from an unexpected server."));
      return;
    }
    if (!code) {
      reply(400, false, "The sign-in answer had no code. Try again from your terminal.");
      return;
    }

    reply(200, true, "You can close this tab and go back to your terminal.");
    pending = null;
    current.resolve(code);
  });

  let port: number;
  try {
    port = await listen(server, preferredPort ?? 0);
  } catch (error) {
    if (!preferredPort) throw error;
    port = await listen(server, 0);
  }

  return {
    port,
    redirectUri: loopbackRedirectUri(port),
    waitForCode(state, options) {
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending = null;
          reject(new OAuthError("timeout", "Sign-in timed out. Run the sign-in again."));
        }, options.timeoutMs);
        timer.unref?.();
        pending = {
          state,
          issuer: options.issuer,
          resolve: (code) => {
            clearTimeout(timer);
            resolve(code);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        };
      });
    },
    close() {
      return new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    },
  };
}

/** Whether this machine can likely open a browser for the user. */
export function canOpenBrowser(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  if (env.ALDUS_NO_BROWSER || env.CI) return false;
  if (platform === "darwin" || platform === "win32") return !(env.SSH_CONNECTION || env.SSH_TTY);
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY || env.BROWSER);
}

/** Opens `url` in the default browser; resolves false when no browser could be started. */
export function openBrowser(url: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  const [command, args] =
    env.BROWSER
      ? [env.BROWSER, [url]]
      : platform === "darwin"
        ? ["open", [url]]
        : platform === "win32"
          ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
          : ["xdg-open", [url]];

  return new Promise((resolve) => {
    try {
      const child = spawn(command, args as string[], { stdio: "ignore", detached: true });
      child.once("error", () => resolve(false));
      child.once("spawn", () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}

export function authorizationUrl(
  meta: AuthorizationServerMetadata,
  params: { clientId: string; redirectUri: string; state: string; challenge: string; scope?: string },
): string {
  const url = new URL(meta.authorization_endpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("scope", params.scope ?? CLI_SCOPES);
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge", params.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

function tokenOf(body: Record<string, unknown> | null): TokenResponse | null {
  return body && typeof body.access_token === "string" && body.access_token ? (body as unknown as TokenResponse) : null;
}

export async function exchangeCode(
  meta: AuthorizationServerMetadata,
  params: { clientId: string; code: string; redirectUri: string; verifier: string },
  fetchImpl: Fetch = fetch,
): Promise<TokenResponse> {
  const { response, body } = await postForm(fetchImpl, meta.token_endpoint, {
    grant_type: "authorization_code",
    code: params.code,
    redirect_uri: params.redirectUri,
    client_id: params.clientId,
    code_verifier: params.verifier,
  });
  const token = tokenOf(body);
  if (!response.ok || !token) throw oauthFailure(body, response.status, "Could not finish signing in");
  return token;
}

export type DeviceAuthorization = {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval?: number;
};

export async function startDeviceAuthorization(
  meta: AuthorizationServerMetadata,
  clientId: string,
  fetchImpl: Fetch = fetch,
): Promise<DeviceAuthorization> {
  if (!meta.device_authorization_endpoint) {
    throw new OAuthError("device_unsupported", "Signing in with a code isn't available; sign in in a browser instead.");
  }
  const { response, body } = await postForm(fetchImpl, meta.device_authorization_endpoint, {
    client_id: clientId,
    scope: CLI_SCOPES,
  });
  if (!response.ok || typeof body?.device_code !== "string" || typeof body.user_code !== "string") {
    throw oauthFailure(body, response.status, "Could not start signing in with a code");
  }
  return body as unknown as DeviceAuthorization;
}

export async function pollDeviceToken(
  meta: AuthorizationServerMetadata,
  params: { clientId: string; device: DeviceAuthorization; sleep: (ms: number) => Promise<void>; now: () => number },
  fetchImpl: Fetch = fetch,
): Promise<TokenResponse> {
  let intervalMs = Math.max(1, params.device.interval ?? 5) * 1000;
  const deadline = params.now() + Math.max(30, params.device.expires_in) * 1000;

  while (params.now() < deadline) {
    await params.sleep(intervalMs);
    const { response, body } = await postForm(fetchImpl, meta.token_endpoint, {
      grant_type: DEVICE_CODE_GRANT,
      device_code: params.device.device_code,
      client_id: params.clientId,
    });
    const token = tokenOf(body);
    if (response.ok && token) return token;

    const error = typeof body?.error === "string" ? body.error : `http_${response.status}`;
    if (error === "authorization_pending") continue;
    if (error === "slow_down") {
      intervalMs += 5000;
      continue;
    }
    if (error === "access_denied") throw new OAuthError(error, "Sign-in was cancelled.");
    if (error === "expired_token") throw new OAuthError(error, "The sign-in code expired. Run the sign-in again.");
    throw oauthFailure(body, response.status, "Could not finish signing in");
  }
  throw new OAuthError("expired_token", "The sign-in code expired. Run the sign-in again.");
}

export async function refreshAccessToken(
  params: { tokenEndpoint: string; clientId: string; refreshToken: string },
  fetchImpl: Fetch = fetch,
): Promise<TokenResponse> {
  const { response, body } = await postForm(fetchImpl, params.tokenEndpoint, {
    grant_type: "refresh_token",
    refresh_token: params.refreshToken,
    client_id: params.clientId,
  });
  const token = tokenOf(body);
  if (!response.ok || !token) throw oauthFailure(body, response.status, "Your sign-in to Aldus has ended");
  return token;
}

/** Revokes a token at the sign-in (RFC 7009); never throws. */
export async function revokeToken(
  params: { revocationEndpoint: string; clientId: string; token: string; hint: "access_token" | "refresh_token" },
  fetchImpl: Fetch = fetch,
): Promise<boolean> {
  try {
    const { response } = await postForm(fetchImpl, params.revocationEndpoint, {
      token: params.token,
      token_type_hint: params.hint,
      client_id: params.clientId,
    });
    return response.ok;
  } catch {
    return false;
  }
}

export function credentialsFromToken(
  token: TokenResponse,
  context: { apiUrl: string; meta: AuthorizationServerMetadata; clientId: string; now: Date; previousRefreshToken?: string | null },
): Credentials {
  return {
    apiUrl: normalizeApiUrl(context.apiUrl),
    token: token.access_token,
    expiresAt:
      typeof token.expires_in === "number" && token.expires_in > 0
        ? new Date(context.now.getTime() + token.expires_in * 1000).toISOString()
        : null,
    refreshToken: token.refresh_token ?? context.previousRefreshToken ?? null,
    clientId: context.clientId,
    issuer: context.meta.issuer,
    tokenEndpoint: context.meta.token_endpoint,
    revocationEndpoint: context.meta.revocation_endpoint ?? null,
    scope: token.scope ?? CLI_SCOPES,
  };
}

export type LoginOptions = {
  apiUrl: string;
  device?: boolean;
  env?: NodeJS.ProcessEnv;
  fetch?: Fetch;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  /** Tells the user what to do (the URL to open, the code to type). */
  say: (text: string) => void;
  /** Opens the browser; defaults to the system's. Returns false when it couldn't. */
  open?: (url: string) => Promise<boolean>;
  canOpen?: boolean;
};

export type LoginResult = { credentials: Credentials; method: "browser" | "device"; credentialsPath: string };

/** Signs in: the browser with PKCE on a loopback listener, or the device code when no browser can open. */
export async function login(options: LoginOptions): Promise<LoginResult> {
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? (() => new Date());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const env = options.env ?? process.env;
  const meta = await discoverAuthorizationServer(options.apiUrl, fetchImpl);
  const known = await loadClientRegistration(meta.issuer, env);
  const wantBrowser = !options.device && (options.canOpen ?? canOpenBrowser(env));

  const finish = async (token: TokenResponse, clientId: string, method: "browser" | "device"): Promise<LoginResult> => {
    const credentials = credentialsFromToken(token, { apiUrl: options.apiUrl, meta, clientId, now: now() });
    const credentialsPath = await saveCredentials(credentials, { env });
    return { credentials, method, credentialsPath };
  };

  const deviceFlow = async (): Promise<LoginResult> => {
    let client = knownClient(meta.issuer, known?.redirectUri ?? loopbackRedirectUri(0)) ?? known;
    if (!client) {
      // Registration needs a loopback redirect even when this sign-in won't use it.
      const probe = await startLoopbackListener();
      await probe.close();
      client = await ensureClient(meta, probe.redirectUri, { env, fetch: fetchImpl, now: now() });
    }
    const device = await startDeviceAuthorization(meta, client.clientId, fetchImpl);
    options.say(
      [
        `To sign in to Aldus, open ${device.verification_uri_complete ?? device.verification_uri}`,
        `and enter the code ${device.user_code}`,
      ].join("\n"),
    );
    const token = await pollDeviceToken(
      meta,
      { clientId: client.clientId, device, sleep, now: () => now().getTime() },
      fetchImpl,
    );
    return finish(token, client.clientId, "device");
  };

  if (!wantBrowser) {
    if (meta.device_authorization_endpoint) return deviceFlow();
    if (options.device) {
      throw new OAuthError("device_unsupported", "Signing in with a code isn't available; sign in in a browser instead.");
    }
  }

  const listener = await startLoopbackListener(known ? portOf(known.redirectUri) : null);
  try {
    const client = await ensureClient(meta, listener.redirectUri, { env, fetch: fetchImpl, now: now() });
    const pkce = createPkce();
    const state = randomState();
    const url = authorizationUrl(meta, {
      clientId: client.clientId,
      redirectUri: listener.redirectUri,
      state,
      challenge: pkce.challenge,
    });
    const codePromise = listener.waitForCode(state, { issuer: meta.issuer, timeoutMs: options.timeoutMs ?? 5 * 60_000 });
    codePromise.catch(() => undefined);

    const opened = wantBrowser ? await (options.open ?? ((u: string) => openBrowser(u, env)))(url) : false;
    if (!opened && meta.device_authorization_endpoint) {
      await listener.close();
      return deviceFlow();
    }
    options.say(
      opened
        ? `Opened your browser to sign in to Aldus. If it didn't open, go to:\n${url}`
        : `To sign in to Aldus, open this link in your browser:\n${url}`,
    );

    const code = await codePromise;
    const token = await exchangeCode(
      meta,
      { clientId: client.clientId, code, redirectUri: listener.redirectUri, verifier: pkce.verifier },
      fetchImpl,
    );
    return finish(token, client.clientId, "browser");
  } finally {
    await listener.close().catch(() => undefined);
  }
}

export type TokenSessionOptions = {
  credentials?: Credentials | null;
  staticToken?: string | null;
  env?: NodeJS.ProcessEnv;
  fetch?: Fetch;
  now?: () => Date;
};

/**
 * Gives the API client a fresh access token: refreshes the stored sign-in
 * shortly before it ends and again when Aldus answers 401.
 */
export class TokenSession {
  private credentials: Credentials | null;
  private readonly staticToken: string | null;
  private refreshing: Promise<string | null> | null = null;
  private readonly options: TokenSessionOptions;

  constructor(options: TokenSessionOptions) {
    this.options = options;
    this.credentials = options.credentials ?? null;
    this.staticToken = options.staticToken?.trim() || null;
  }

  private nowMs(): number {
    return (this.options.now ?? (() => new Date()))().getTime();
  }

  canRefresh(): boolean {
    const c = this.credentials;
    return !this.staticToken && Boolean(c?.refreshToken && c.clientId && c.tokenEndpoint);
  }

  /** The token to send now, refreshed first when it ends within a minute. */
  async token(): Promise<string | null> {
    if (this.staticToken) return this.staticToken;
    const c = this.credentials;
    if (!c) return null;
    const expMs = c.expiresAt ? Date.parse(c.expiresAt) : Number.NaN;
    if (Number.isFinite(expMs) && expMs - REFRESH_EARLY_MS <= this.nowMs() && this.canRefresh()) {
      return (await this.refresh()) ?? c.token;
    }
    return c.token;
  }

  /** Refreshes the stored sign-in; null when it can't be refreshed. */
  async refresh(): Promise<string | null> {
    if (!this.canRefresh()) return null;
    this.refreshing ??= this.doRefresh().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async doRefresh(): Promise<string | null> {
    const c = this.credentials!;
    try {
      const token = await refreshAccessToken(
        { tokenEndpoint: c.tokenEndpoint!, clientId: c.clientId!, refreshToken: c.refreshToken! },
        this.options.fetch,
      );
      const next: Credentials = {
        ...c,
        token: token.access_token,
        expiresAt:
          typeof token.expires_in === "number" && token.expires_in > 0
            ? new Date(this.nowMs() + token.expires_in * 1000).toISOString()
            : null,
        refreshToken: token.refresh_token ?? c.refreshToken,
        scope: token.scope ?? c.scope ?? null,
      };
      await saveCredentials(next, { env: this.options.env });
      this.credentials = next;
      return next.token;
    } catch {
      // Another `aldus` may have refreshed (and rotated) it first: use what it saved.
      const onDisk = await loadCredentials({ env: this.options.env }).catch(() => null);
      if (onDisk && onDisk.token !== c.token) {
        this.credentials = onDisk;
        return onDisk.token;
      }
      return null;
    }
  }
}
