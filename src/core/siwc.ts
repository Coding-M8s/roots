/**
 * "Sign in with ChatGPT" (SIWC) for open-source / locally hosted apps: ChatGPT plan usage.
 * Implemented strictly from OpenAI's documentation (read 2026-11-27). Nothing here uses the Codex CLI's
 * client ID, its auth.json or its tokens; Roots registers/uses its own OAuth client and owns its tokens.
 *
 * Docs relied on (quoted where used below):
 *  - https://developers.openai.com/siwc/token-sharing-open-source            (overview, host ID)
 *  - https://developers.openai.com/siwc/token-sharing-open-source/sign-in    (authorize, callback, exchange, ID token, storage)
 *  - https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions (refresh, revoke, sign-out)
 *  - https://developers.openai.com/siwc/token-sharing-open-source/token-reference (lifetimes)
 *  - https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery (refresh errors)
 *  - https://developers.openai.com/siwc/request-client-id                    (client ID)
 *
 * Tokens live ONLY in the OS keychain (SecretStore). Prefs (SQLite) hold non-secret facts only: configured
 * client ID, issued client ID, opaque host ID, verified subject.
 */
import { createHash, createPublicKey, randomBytes, randomUUID, verify as cryptoVerify } from "node:crypto";
import { Database } from "bun:sqlite";
import { dirname, join } from "node:path";
import { ensurePrivateDir, resolveDataDir } from "../storage/db.ts";

export const SIWC = {
  issuer: "https://auth.openai.com",
  /** sign-in: "Open the system browser at this endpoint" */
  authorizeUrl: "https://auth.openai.com/api/accounts/authorize",
  /** sign-in: "POST a form-encoded authorization_code grant to" this endpoint. No client secret. */
  tokenUrl: "https://auth.openai.com/api/accounts/oauth/token",
  /** profiles-and-sessions: "Find the revocation_endpoint at" the discovery document. */
  discoveryUrl: "https://auth.openai.com/.well-known/openid-configuration",
  resource: "https://api.openai.com/v1",
  /** sign-in: scope = identity scopes plus ChatGPT plan usage scopes. */
  scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
  /** "Confirm that the granted scopes include chatgpt.tokens.use.direct before inference." */
  requiredScope: "chatgpt.tokens.use.direct",
  /** sign-in: "dynamic_agent_client for first-time registration." */
  dynamicClientId: "dynamic_agent_client",
  /** codex-app-server: clientInfo.name "should match the agent_name_hint sent during new user registration". */
  agentNameHint: "roots",
  requestClientIdUrl: "https://developers.openai.com/siwc/request-client-id",
  interestFormUrl: "https://openai.com/form/sign-in-with-chatgpt-interest/",
  callbackPath: "/auth/callback",
  /** Refresh "near access-token expiry". Access tokens last one hour (token-reference). */
  refreshSkewMs: 5 * 60_000,
} as const;

export const SIWC_SECRETS = {
  access: "ROOTS_SIWC_ACCESS_TOKEN",
  refresh: "ROOTS_SIWC_REFRESH_TOKEN",
  id: "ROOTS_SIWC_ID_TOKEN",
  expiresAt: "ROOTS_SIWC_EXPIRES_AT",
  scopes: "ROOTS_SIWC_SCOPES",
} as const;

export const PREF_CLIENT_ID = "siwc.clientId"; // user-configured (may be "dynamic_agent_client")
export const PREF_ISSUED_CLIENT_ID = "siwc.issuedClientId"; // issued by OpenAI at registration
export const PREF_HOST_ID = "siwc.hostId";
export const PREF_SUBJECT = "siwc.subject";
export const ENV_CLIENT_ID = "ROOTS_OPENAI_SIWC_CLIENT_ID";

export interface SecretsLike {
  get(name: string): Promise<string | undefined>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<boolean>;
}
export interface PrefsLike {
  get<T>(key: string): T | undefined;
  set(key: string, value: unknown): void;
}
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export const clientIdMissingDetail = () => `Roots needs an OpenAI SIWC client ID — request one at ${SIWC.requestClientIdUrl}`;

/** Env var wins over prefs key `siwc.clientId`. */
export function configuredClientId(prefs: PrefsLike | undefined, env: Record<string, string | undefined> = process.env): string | undefined {
  return env[ENV_CLIENT_ID]?.trim() || prefs?.get<string>(PREF_CLIENT_ID)?.trim() || undefined;
}

// ---------------------------------------------------------------------------
// PKCE / authorize URL
// ---------------------------------------------------------------------------

const b64url = (b: Buffer) => b.toString("base64url");
export const randomToken = (bytes = 32) => b64url(randomBytes(bytes));

/** sign-in: code_challenge_method S256; "Base64url-encoded SHA-256 digest of the PKCE verifier, without padding." */
export function generatePkce(): { verifier: string; challenge: string; method: "S256" } {
  const verifier = randomToken(48); // 64 chars, within RFC 7636's 43..128
  return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()), method: "S256" };
}

export interface AuthUrlInput {
  clientId: string;
  hostId: string;
  redirectUri: string;
  state: string;
  nonce: string;
  codeChallenge: string;
  /** Only on initial dynamic registration. Omit on reauthorization. */
  agentNameHint?: string;
  idTokenHint?: string;
}

export function buildAuthUrl(i: AuthUrlInput): string {
  const q = new URLSearchParams();
  q.set("client_id", i.clientId);
  if (i.agentNameHint) q.set("agent_name_hint", i.agentNameHint);
  q.set("ext_agent_host_id", i.hostId);
  if (i.idTokenHint) q.set("id_token_hint", i.idTokenHint);
  q.set("response_type", "code");
  q.set("redirect_uri", i.redirectUri);
  q.set("scope", SIWC.scope);
  q.set("resource", SIWC.resource);
  q.set("state", i.state);
  q.set("nonce", i.nonce);
  q.set("code_challenge_method", "S256");
  q.set("code_challenge", i.codeChallenge);
  return `${SIWC.authorizeUrl}?${q.toString()}`;
}

/** Log-safe form of an authorization URL ("Redact any authorization URL containing that hint"). */
export const redactAuthUrl = (u: string) => u.replace(/([?&]id_token_hint=)[^&]*/, "$1[REDACTED]");

// ---------------------------------------------------------------------------
// Token endpoint
// ---------------------------------------------------------------------------

export interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
}

export class SiwcError extends Error {
  constructor(message: string, readonly code?: string, readonly terminal = false, readonly status?: number) {
    super(message);
  }
}

/** errors-and-recovery: refresh errors after which "Clear the unusable tokens and repeat OAuth with the saved client ID." */
export const TERMINAL_REFRESH_ERRORS = new Set([
  "invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused",
]);

async function postForm(f: FetchLike, url: string, body: Record<string, string>): Promise<Response> {
  return f(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(body).toString(),
  });
}

async function readTokenResponse(res: Response, what: string): Promise<TokenResponse> {
  let json: any = null;
  try { json = await res.json(); } catch { /* non-JSON body */ }
  if (!res.ok) {
    const code = typeof json?.error === "string" ? json.error : typeof json?.error?.code === "string" ? json.error.code : undefined;
    throw new SiwcError(`${what} failed (HTTP ${res.status}${code ? `, ${code}` : ""})`, code, !!code && TERMINAL_REFRESH_ERRORS.has(code), res.status);
  }
  if (!json || typeof json.access_token !== "string") throw new SiwcError(`${what}: response had no access_token`);
  return json as TokenResponse;
}

/** sign-in: client_id, code, code_verifier, redirect_uri, resource. "No client secret is required." */
export async function exchangeCode(f: FetchLike, p: { clientId: string; code: string; verifier: string; redirectUri: string }): Promise<TokenResponse> {
  const res = await postForm(f, SIWC.tokenUrl, {
    grant_type: "authorization_code",
    client_id: p.clientId,
    code: p.code,
    code_verifier: p.verifier,
    redirect_uri: p.redirectUri,
    resource: SIWC.resource,
  });
  return readTokenResponse(res, "Token exchange");
}

/**
 * profiles-and-sessions: grant_type=refresh_token, the client_id saved with that token set (not
 * dynamic_agent_client), the saved refresh_token, resource. "Omit scope to keep the existing grant."
 */
export async function refreshGrant(f: FetchLike, p: { clientId: string; refreshToken: string }): Promise<TokenResponse> {
  if (p.clientId === SIWC.dynamicClientId) throw new SiwcError("Refresh needs the issued client ID, not dynamic_agent_client");
  const res = await postForm(f, SIWC.tokenUrl, {
    grant_type: "refresh_token",
    client_id: p.clientId,
    refresh_token: p.refreshToken,
    resource: SIWC.resource,
  });
  return readTokenResponse(res, "Token refresh");
}

// ---------------------------------------------------------------------------
// ID token validation (sign-in section 4)
// ---------------------------------------------------------------------------

export interface IdClaims { iss: string; sub: string; aud: string | string[]; exp: number; nonce?: string; email?: string }

const decodeJson = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString("utf8"));

/**
 * "Verify the signature against OpenAI's published JWKS. Check the issuer, audience (must equal the issued
 * client ID), expiration, and the saved nonce."
 */
export async function validateIdToken(f: FetchLike, idToken: string, expect: { clientId: string; nonce: string; now?: number }): Promise<IdClaims> {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new SiwcError("ID token is not a JWT");
  const header = decodeJson(parts[0]!);
  const claims = decodeJson(parts[1]!) as IdClaims;
  const disc = await (await f(SIWC.discoveryUrl)).json() as { issuer?: string; jwks_uri?: string };
  if (!disc.jwks_uri) throw new SiwcError("Discovery document has no jwks_uri");
  const jwks = await (await f(disc.jwks_uri)).json() as { keys?: any[] };
  const jwk = (jwks.keys ?? []).find((k) => (header.kid ? k.kid === header.kid : true) && (!k.use || k.use === "sig"));
  if (!jwk) throw new SiwcError("No matching signing key in OpenAI's JWKS");
  const key = createPublicKey({ key: jwk, format: "jwk" });
  const data = new Uint8Array(Buffer.from(`${parts[0]}.${parts[1]}`));
  const sig = new Uint8Array(Buffer.from(parts[2]!, "base64url"));
  let ok = false;
  if (header.alg === "RS256") ok = cryptoVerify("sha256", data, key, sig);
  else if (header.alg === "ES256") ok = cryptoVerify("sha256", data, { key, dsaEncoding: "ieee-p1363" }, sig);
  else throw new SiwcError(`Unsupported ID token alg ${String(header.alg)}`);
  if (!ok) throw new SiwcError("ID token signature is invalid");
  if (claims.iss !== (disc.issuer ?? SIWC.issuer) || claims.iss !== SIWC.issuer) throw new SiwcError("ID token issuer mismatch");
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(expect.clientId)) throw new SiwcError("ID token audience does not match the issued client ID");
  if (!(claims.exp * 1000 > (expect.now ?? Date.now()))) throw new SiwcError("ID token expired");
  if (claims.nonce !== expect.nonce) throw new SiwcError("ID token nonce mismatch");
  if (!claims.sub) throw new SiwcError("ID token has no subject");
  return claims;
}

// ---------------------------------------------------------------------------
// Loopback callback
// ---------------------------------------------------------------------------

export interface CallbackResult { code: string; clientId?: string; scope?: string }

/**
 * sign-in: redirect_uri is "An HTTP loopback URI on 127.0.0.1 ... Don't use localhost." Start the listener
 * before opening the browser. Validate state; handle OAuth `error` first; `error=access_denied` -> stop.
 */
export function startLoopback(expectedState: string, opts: { port?: number; timeoutMs?: number } = {}) {
  let resolve!: (r: CallbackResult) => void;
  let reject!: (e: Error) => void;
  const result = new Promise<CallbackResult>((res, rej) => { resolve = res; reject = rej; });
  const handle = (req: Request): Response => {
    const u = new URL(req.url);
    if (u.pathname !== SIWC.callbackPath) return new Response("Not found", { status: 404 });
    const done = (msg: string, status = 200) => new Response(`<!doctype html><meta charset="utf-8"><title>Roots</title><p>${msg}</p>`, { status, headers: { "content-type": "text/html; charset=utf-8" } });
    // Only the request that carries our state ends the wait. Any other one is answered and ignored.
    if (u.searchParams.get("state") !== expectedState) {
      return done("Sign-in failed (state mismatch). You can close this tab.", 400);
    }
    const error = u.searchParams.get("error");
    if (error) {
      reject(new SiwcError(error === "access_denied" ? "Sign-in was denied" : `Sign-in error: ${error}`, error));
      return done("Sign-in was not completed. You can close this tab.", 400);
    }
    const code = u.searchParams.get("code");
    if (!code) { reject(new SiwcError("Callback had no authorization code")); return done("Sign-in failed. You can close this tab.", 400); }
    resolve({ code, clientId: u.searchParams.get("client_id") ?? undefined, scope: u.searchParams.get("scope") ?? undefined });
    return done("Signed in. You can close this tab and return to Roots.");
  };
  let server: ReturnType<typeof Bun.serve>;
  try { server = Bun.serve({ hostname: "127.0.0.1", port: opts.port ?? 1455, fetch: handle }); }
  catch { server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handle }); }
  const timer = setTimeout(() => reject(new SiwcError("Timed out waiting for the browser sign-in")), opts.timeoutMs ?? 5 * 60_000);
  return {
    redirectUri: `http://127.0.0.1:${server.port}${SIWC.callbackPath}`,
    result,
    close: () => { clearTimeout(timer); void server.stop(); },
  };
}

export function openBrowserCommand(url: string, platform = process.platform): string[] {
  if (platform === "darwin") return ["open", url];
  if (platform === "win32") return ["cmd", "/c", "start", "", url.replace(/&/g, "^&")];
  return ["xdg-open", url];
}

export function openBrowser(url: string): boolean {
  try { Bun.spawn(openBrowserCommand(url), { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref(); return true; }
  catch { return false; }
}

// ---------------------------------------------------------------------------
// Session manager: keychain-only token storage, refresh, logout
// ---------------------------------------------------------------------------

/** A lock shared by every Roots process on this computer. `run` waits (bounded) for it, then runs `fn` while held. */
export interface SiwcLock { run<T>(fn: () => Promise<T>): Promise<T> }

/**
 * Cross-process lock: a tiny SQLite file held with BEGIN IMMEDIATE. The OS drops the file lock when the
 * holder dies, so there is no stale-lock cleanup. A busy wait inside bun:sqlite would block the event loop,
 * so retry with a zero busy timeout and an async sleep. The file never holds tokens.
 */
export function fileSiwcLock(path: string = join(resolveDataDir(), "siwc.lock"), o: { timeoutMs?: number; pollMs?: number } = {}): SiwcLock {
  const timeoutMs = o.timeoutMs ?? 30_000;
  const pollMs = o.pollMs ?? 25;
  return {
    async run(fn) {
      ensurePrivateDir(dirname(path));
      const db = new Database(path, { create: true });
      try {
        db.exec("PRAGMA busy_timeout = 0");
        const deadline = Date.now() + timeoutMs;
        for (;;) {
          // A non-empty file is needed: SQLite does not lock a zero-byte database across processes.
          try { db.exec("CREATE TABLE IF NOT EXISTS lock (x)"); db.exec("BEGIN IMMEDIATE"); break; }
          catch (e) {
            if (!/locked|busy/i.test(String((e as Error).message))) throw e;
            if (Date.now() >= deadline) throw new SiwcError(`Another Roots program is renewing the ChatGPT sign-in and did not finish within ${Math.round(timeoutMs / 1000)}s. Try again.`);
            await new Promise<void>((r) => setTimeout(r, pollMs));
          }
        }
        try { return await fn(); }
        finally { try { db.exec("ROLLBACK"); } catch { /* connection closes below */ } }
      } finally { db.close(); }
    },
  };
}

export type SiwcState =
  | { ready: true }
  | { ready: false; reason: "no_client_id" | "not_signed_in" | "no_scope"; detail: string };

export class SiwcAuth {
  private refreshing: Promise<string> | null = null;
  constructor(private o: { secrets: SecretsLike; prefs?: PrefsLike; fetch?: FetchLike; env?: Record<string, string | undefined>; now?: () => number; lock?: SiwcLock }) {}
  /** Production callers pass fileSiwcLock(); without one, token changes are serialized in-process only. */
  private locked<T>(fn: () => Promise<T>): Promise<T> { return this.o.lock ? this.o.lock.run(fn) : fn(); }

  private get f(): FetchLike { return this.o.fetch ?? ((u, i) => fetch(u, i)); }
  private now() { return (this.o.now ?? Date.now)(); }

  configuredClientId() { return configuredClientId(this.o.prefs, this.o.env); }

  /** profiles-and-sessions: "reuse the issued client_id and the stable ext_agent_host_id". */
  async hostId(): Promise<string> {
    // sign-in/overview: opaque, per host, stable; "urn:uuid:…: a UUIDv4 generated once per host".
    let id = this.o.prefs?.get<string>(PREF_HOST_ID);
    if (!id) { id = `urn:uuid:${randomUUID()}`; this.o.prefs?.set(PREF_HOST_ID, id); }
    return id;
  }

  /** The client ID bound to saved tokens: the issued one, else a concrete configured one. */
  activeClientId(): string | undefined {
    const issued = this.o.prefs?.get<string>(PREF_ISSUED_CLIENT_ID);
    if (issued) return issued;
    const c = this.configuredClientId();
    return c && c !== SIWC.dynamicClientId ? c : undefined;
  }

  async state(): Promise<SiwcState> {
    if (!this.configuredClientId()) return { ready: false, reason: "no_client_id", detail: clientIdMissingDetail() };
    const refresh = await this.o.secrets.get(SIWC_SECRETS.refresh);
    const access = await this.o.secrets.get(SIWC_SECRETS.access);
    if (!refresh && !access) return { ready: false, reason: "not_signed_in", detail: "Not signed in. Run `roots auth login codex`." };
    const scopes = (await this.o.secrets.get(SIWC_SECRETS.scopes)) ?? "";
    if (!scopes.split(/\s+/).includes(SIWC.requiredScope)) {
      return { ready: false, reason: "no_scope", detail: `Granted scopes do not include ${SIWC.requiredScope}; run \`roots auth login codex\` again.` };
    }
    return { ready: true };
  }

  private async save(t: TokenResponse, prevRefresh?: string): Promise<void> {
    // "After a successful refresh, replace the access token, expiry, granted scopes, and rotating refresh token together."
    const expiresAt = this.now() + (t.expires_in ?? 3600) * 1000;
    const refresh = t.refresh_token ?? prevRefresh;
    const s = this.o.secrets;
    await s.set(SIWC_SECRETS.access, t.access_token);
    if (refresh) await s.set(SIWC_SECRETS.refresh, refresh);
    if (t.id_token) await s.set(SIWC_SECRETS.id, t.id_token);
    await s.set(SIWC_SECRETS.expiresAt, String(expiresAt));
    if (t.scope) await s.set(SIWC_SECRETS.scopes, t.scope);
  }

  async clearTokens(): Promise<void> {
    for (const n of Object.values(SIWC_SECRETS)) await this.o.secrets.delete(n).catch(() => false);
  }

  /** Interactive browser flow ("roots auth login codex"). */
  async login(io: { print(s: string): void; openBrowser?: (url: string) => boolean; port?: number; timeoutMs?: number }): Promise<void> {
    const configured = this.configuredClientId();
    if (!configured) throw new SiwcError(clientIdMissingDetail());
    const hostId = await this.hostId();
    const issued = this.o.prefs?.get<string>(PREF_ISSUED_CLIENT_ID);
    const dynamic = configured === SIWC.dynamicClientId && !issued;
    const clientId = dynamic ? SIWC.dynamicClientId : (issued ?? configured);
    const savedId = await this.o.secrets.get(SIWC_SECRETS.id);
    const pkce = generatePkce();
    const state = randomToken(24);
    const nonce = randomToken(24);
    const loop = startLoopback(state, { port: io.port, timeoutMs: io.timeoutMs });
    try {
      const url = buildAuthUrl({
        clientId, hostId, redirectUri: loop.redirectUri, state, nonce, codeChallenge: pkce.challenge,
        agentNameHint: dynamic ? SIWC.agentNameHint : undefined, // "omit it on reauthorization"
        idTokenHint: !dynamic ? savedId : undefined,
      });
      io.print("Open this URL in your browser to sign in with ChatGPT:");
      io.print(url); // user's own terminal only; use redactAuthUrl() before any logging
      (io.openBrowser ?? openBrowser)(url);
      const cb = await loop.result;
      // "On new registration, the callback returns the issued client_id. If it's missing, treat registration as incomplete."
      let issuedId = clientId;
      if (dynamic) {
        if (!cb.clientId) throw new SiwcError("Registration incomplete: the callback had no client_id");
        issuedId = cb.clientId;
      } else if (cb.clientId && cb.clientId !== clientId) {
        throw new SiwcError("Callback client_id differs from the requested client; rejecting"); // "reject the result"
      }
      const tok = await exchangeCode(this.f, { clientId: issuedId, code: cb.code, verifier: pkce.verifier, redirectUri: loop.redirectUri });
      if (!tok.id_token) throw new SiwcError("Token response had no id_token");
      const claims = await validateIdToken(this.f, tok.id_token, { clientId: issuedId, nonce });
      const prevSub = this.o.prefs?.get<string>(PREF_SUBJECT);
      if (prevSub && prevSub !== claims.sub && issued) throw new SiwcError("Signed in as a different account than the saved registration; refusing to replace its credentials");
      // "A valid ID token does not authorize plan usage. Confirm that the granted scopes include chatgpt.tokens.use.direct."
      const granted = (tok.scope ?? cb.scope ?? "").split(/[\s+]+/);
      if (!granted.includes(SIWC.requiredScope)) throw new SiwcError(`ChatGPT plan usage was not granted (missing ${SIWC.requiredScope})`);
      await this.locked(async () => {
        await this.save({ ...tok, scope: granted.join(" ") });
        this.o.prefs?.set(PREF_ISSUED_CLIENT_ID, issuedId);
        this.o.prefs?.set(PREF_SUBJECT, claims.sub);
      });
    } finally {
      loop.close();
    }
  }

  /** Valid access token, refreshing first when within refreshSkewMs of expiry. Serialized per process and, with a lock, across Roots programs. */
  async getAccessToken(): Promise<string> {
    const st = await this.state();
    if (!st.ready) throw new SiwcError(st.detail);
    const access = await this.o.secrets.get(SIWC_SECRETS.access);
    const exp = Number(await this.o.secrets.get(SIWC_SECRETS.expiresAt));
    if (access && Number.isFinite(exp) && exp - this.now() > SIWC.refreshSkewMs) return access;
    return this.refresh(access);
  }

  /** Expiry (ms epoch) of the stored access token, if known. */
  async expiresAt(): Promise<number | undefined> {
    const n = Number(await this.o.secrets.get(SIWC_SECRETS.expiresAt));
    return Number.isFinite(n) && n > 0 ? n : undefined;
  }

  /**
   * Renew the access token. `stale` is the access token the caller found unusable (expired, or rejected with
   * 401); default: the one saved now. "Serialize refreshes per session so two processes don't race": calls in
   * one process share a promise; Roots processes share the lock, and after getting it the saved token is read
   * again, so a token another process already renewed is returned without a request (refresh tokens rotate).
   */
  async refresh(stale?: string): Promise<string> {
    stale ??= await this.o.secrets.get(SIWC_SECRETS.access);
    this.refreshing ??= this.locked(() => this.doRefresh(stale)).finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  private async doRefresh(stale: string | undefined): Promise<string> {
    const access = await this.o.secrets.get(SIWC_SECRETS.access);
    const exp = Number(await this.o.secrets.get(SIWC_SECRETS.expiresAt));
    if (access && access !== stale && Number.isFinite(exp) && exp - this.now() > SIWC.refreshSkewMs) return access;
    const refreshToken = await this.o.secrets.get(SIWC_SECRETS.refresh);
    const clientId = this.activeClientId();
    if (!refreshToken || !clientId) throw new SiwcError("No saved refresh token; run `roots auth login codex`.", undefined, true);
    try {
      const t = await refreshGrant(this.f, { clientId, refreshToken });
      await this.save(t, refreshToken);
      return t.access_token;
    } catch (e) {
      // errors-and-recovery: terminal refresh errors -> "Clear the unusable tokens and repeat OAuth with the saved client ID."
      // "Don't delete credentials for temporary network or infrastructure failures."
      if (e instanceof SiwcError && e.terminal) {
        await this.clearTokens();
        throw new SiwcError(`ChatGPT sign-in expired (${e.code}). Run \`roots auth login codex\` again.`, e.code, true);
      }
      throw e;
    }
  }

  /**
   * Sign out: "stop requests, attempt revocation, then clear the access, refresh, and ID tokens. Keep the
   * account-to-client mapping and host ID." Returns whether remote revocation was confirmed.
   */
  logout(opts: { retries?: number; sleep?: (ms: number) => Promise<void> } = {}): Promise<{ revoked: boolean }> {
    // Held for the whole sign-out so a renewal in another process cannot write tokens back afterwards.
    return this.locked(() => this.doLogout(opts));
  }

  private async doLogout(opts: { retries?: number; sleep?: (ms: number) => Promise<void> }): Promise<{ revoked: boolean }> {
    const refreshToken = await this.o.secrets.get(SIWC_SECRETS.refresh);
    const clientId = this.activeClientId();
    let revoked = !refreshToken; // nothing to revoke
    if (refreshToken && clientId) {
      const sleep = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
      for (let i = 0; i <= (opts.retries ?? 3) && !revoked; i++) {
        try {
          const disc = await (await this.f(SIWC.discoveryUrl)).json() as { revocation_endpoint?: string };
          if (!disc.revocation_endpoint) break;
          const res = await postForm(this.f, disc.revocation_endpoint, { token: refreshToken, token_type_hint: "refresh_token", client_id: clientId });
          if (res.ok) revoked = true; // "An empty HTTP 200 means success, including when the token was already invalid."
          else if (res.status < 500) break;
        } catch { /* network failure: retry with backoff */ }
        if (!revoked) await sleep(500 * 2 ** i);
      }
    }
    await this.clearTokens();
    return { revoked };
  }
}
