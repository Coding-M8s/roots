import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PREF_CLIENT_ID, PREF_HOST_ID, PREF_ISSUED_CLIENT_ID, SIWC, SIWC_SECRETS, SiwcAuth, buildAuthUrl, fileSiwcLock, clientIdMissingDetail,
  configuredClientId, exchangeCode, generatePkce, openBrowserCommand, redactAuthUrl, refreshGrant, startLoopback, type FetchLike,
} from "../src/core/siwc.ts";
import { openDb } from "../src/storage/db.ts";
import { makeRepos } from "../src/storage/repositories.ts";

class MemSecrets {
  m = new Map<string, string>();
  async get(n: string) { return this.m.get(n); }
  async set(n: string, v: string) { this.m.set(n, v); }
  async delete(n: string) { return this.m.delete(n); }
}
class MemPrefs {
  m = new Map<string, unknown>();
  get<T>(k: string) { return this.m.get(k) as T | undefined; }
  set(k: string, v: unknown) { this.m.set(k, v); }
}

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", use: "sig", alg: "RS256" };
const b = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
function idToken(claims: Record<string, unknown>) {
  const head = b({ alg: "RS256", kid: "k1", typ: "JWT" });
  const body = b(claims);
  const sig = sign("sha256", new Uint8Array(Buffer.from(`${head}.${body}`)), privateKey).toString("base64url");
  return `${head}.${body}.${sig}`;
}

interface Call { url: string; body: URLSearchParams }
function mockFetch(handlers: { token?: (b: URLSearchParams) => { status?: number; json: unknown }; revoke?: () => number } = {}) {
  const calls: Call[] = [];
  const f: FetchLike = async (url, init) => {
    const body = new URLSearchParams(String(init?.body ?? ""));
    calls.push({ url, body });
    if (url === SIWC.discoveryUrl) return Response.json({ issuer: SIWC.issuer, jwks_uri: "https://auth.openai.com/jwks", revocation_endpoint: "https://auth.openai.com/revoke" });
    if (url === "https://auth.openai.com/jwks") return Response.json({ keys: [jwk] });
    if (url === "https://auth.openai.com/revoke") return new Response("", { status: handlers.revoke?.() ?? 200 });
    if (url === SIWC.tokenUrl) { const r = handlers.token!(body); return Response.json(r.json, { status: r.status ?? 200 }); }
    throw new Error(`unexpected fetch ${url}`);
  };
  return { f, calls };
}

describe("pkce and authorize url", () => {
  test("S256 challenge is base64url sha256 of verifier, fresh each time", () => {
    const a = generatePkce(), c = generatePkce();
    expect(a.verifier.length).toBeGreaterThanOrEqual(43);
    expect(a.verifier).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(a.challenge).toBe(createHash("sha256").update(a.verifier).digest().toString("base64url"));
    expect(a.challenge).not.toContain("=");
    expect(a.verifier).not.toBe(c.verifier);
  });

  test("auth URL carries exactly the documented params", () => {
    const u = new URL(buildAuthUrl({ clientId: "dynamic_agent_client", agentNameHint: "roots", hostId: "urn:uuid:1", redirectUri: "http://127.0.0.1:1455/auth/callback", state: "S", nonce: "N", codeChallenge: "C" }));
    expect(`${u.origin}${u.pathname}`).toBe("https://auth.openai.com/api/accounts/authorize");
    const q = Object.fromEntries(u.searchParams);
    expect(q).toEqual({
      client_id: "dynamic_agent_client", agent_name_hint: "roots", ext_agent_host_id: "urn:uuid:1", response_type: "code",
      redirect_uri: "http://127.0.0.1:1455/auth/callback", scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
      resource: "https://api.openai.com/v1", state: "S", nonce: "N", code_challenge_method: "S256", code_challenge: "C",
    });
  });

  test("reauthorization omits agent_name_hint and may send id_token_hint (redactable)", () => {
    const url = buildAuthUrl({ clientId: "oaiapp_x", hostId: "urn:uuid:1", redirectUri: "http://127.0.0.1:1/auth/callback", state: "S", nonce: "N", codeChallenge: "C", idTokenHint: "HINT" });
    const u = new URL(url);
    expect(u.searchParams.has("agent_name_hint")).toBe(false);
    expect(u.searchParams.get("id_token_hint")).toBe("HINT");
    expect(redactAuthUrl(url)).not.toContain("HINT");
  });

  test("browser opener per platform", () => {
    expect(openBrowserCommand("u", "linux")[0]).toBe("xdg-open");
    expect(openBrowserCommand("u", "darwin")[0]).toBe("open");
    expect(openBrowserCommand("u", "win32").slice(0, 3)).toEqual(["cmd", "/c", "start"]);
  });
});

describe("token endpoint", () => {
  test("code exchange sends documented fields and no secret", async () => {
    const m = mockFetch({ token: () => ({ json: { access_token: "A", refresh_token: "R", expires_in: 3600 } }) });
    const t = await exchangeCode(m.f, { clientId: "oaiapp_x", code: "CODE", verifier: "V", redirectUri: "http://127.0.0.1:1455/auth/callback" });
    expect(t.access_token).toBe("A");
    expect(m.calls[0]!.url).toBe(SIWC.tokenUrl);
    expect(Object.fromEntries(m.calls[0]!.body)).toEqual({ grant_type: "authorization_code", client_id: "oaiapp_x", code: "CODE", code_verifier: "V", redirect_uri: "http://127.0.0.1:1455/auth/callback", resource: "https://api.openai.com/v1" });
  });

  test("refresh sends saved client id, no scope; refuses dynamic_agent_client", async () => {
    const m = mockFetch({ token: () => ({ json: { access_token: "A2", refresh_token: "R2", expires_in: 3600 } }) });
    await refreshGrant(m.f, { clientId: "oaiapp_x", refreshToken: "R" });
    expect(Object.fromEntries(m.calls[0]!.body)).toEqual({ grant_type: "refresh_token", client_id: "oaiapp_x", refresh_token: "R", resource: "https://api.openai.com/v1" });
    await expect(refreshGrant(m.f, { clientId: "dynamic_agent_client", refreshToken: "R" })).rejects.toThrow();
  });
});

describe("sign-in callback", () => {
  test("only the request with the right state ends the wait", async () => {
    const l = startLoopback("S", { port: 0, timeoutMs: 5000 });
    try {
      expect((await fetch(`${l.redirectUri}?state=other&code=X`)).status).toBe(400);
      expect((await fetch(`${l.redirectUri}?state=S&code=CODE`)).status).toBe(200);
      expect((await l.result).code).toBe("CODE");
    } finally { l.close(); }
  });
});

describe("client id gating", () => {
  test("env wins over prefs; absent -> not ready with request URL", async () => {
    const prefs = new MemPrefs();
    expect(configuredClientId(prefs, {})).toBeUndefined();
    prefs.set(PREF_CLIENT_ID, "from_prefs");
    expect(configuredClientId(prefs, {})).toBe("from_prefs");
    expect(configuredClientId(prefs, { ROOTS_OPENAI_SIWC_CLIENT_ID: "from_env" })).toBe("from_env");
    const none = new SiwcAuth({ secrets: new MemSecrets(), prefs: new MemPrefs(), env: {} });
    const st = await none.state();
    expect(st).toMatchObject({ ready: false, reason: "no_client_id", detail: clientIdMissingDetail() });
    expect(clientIdMissingDetail()).toContain("https://developers.openai.com/siwc/request-client-id");
  });
});

describe("login, refresh, logout", () => {
  async function loginWith(opts: { scope?: string; clientId?: string } = {}) {
    const secrets = new MemSecrets();
    const prefs = new MemPrefs();
    prefs.set(PREF_CLIENT_ID, "dynamic_agent_client");
    let nonce = "";
    const m = mockFetch({ token: (body) => {
      if (body.get("grant_type") === "authorization_code") {
        return { json: { access_token: "ACCESS1", refresh_token: "REFRESH1", expires_in: 3600, scope: opts.scope ?? SIWC.scope, id_token: idToken({ iss: SIWC.issuer, sub: "user-1", aud: "oaiapp_issued", exp: Math.floor(Date.now() / 1000) + 600, nonce }) } };
      }
      return { json: { access_token: "ACCESS2", refresh_token: "REFRESH2", expires_in: 3600, scope: SIWC.scope } };
    } });
    let authUrl = "";
    const auth = new SiwcAuth({ secrets, prefs, fetch: m.f, env: {} });
    const p = auth.login({
      print() {}, port: 0, timeoutMs: 5000,
      openBrowser: (url) => {
        authUrl = url;
        const u = new URL(url);
        nonce = u.searchParams.get("nonce")!;
        const cb = new URL(u.searchParams.get("redirect_uri")!);
        cb.searchParams.set("code", "CODE1");
        cb.searchParams.set("state", u.searchParams.get("state")!);
        cb.searchParams.set("client_id", opts.clientId ?? "oaiapp_issued");
        fetch(cb).catch(() => {}); // stand-in for the browser redirect (loopback only)
        return true;
      },
    });
    return { p, secrets, prefs, auth, m, authUrl: () => authUrl };
  }

  test("full flow: dynamic registration, PKCE verifier sent, tokens only in keychain store", async () => {
    const t = await loginWith();
    await t.p;
    expect(new URL(t.authUrl()).searchParams.get("client_id")).toBe("dynamic_agent_client");
    expect(new URL(t.authUrl()).searchParams.get("agent_name_hint")).toBe("roots");
    const ex = t.m.calls.find((c) => c.body.get("grant_type") === "authorization_code")!;
    expect(ex.body.get("client_id")).toBe("oaiapp_issued");
    expect(createHash("sha256").update(ex.body.get("code_verifier")!).digest().toString("base64url")).toBe(new URL(t.authUrl()).searchParams.get("code_challenge")!);
    expect(ex.body.get("redirect_uri")).toBe(new URL(t.authUrl()).searchParams.get("redirect_uri")!);
    expect(t.secrets.m.get(SIWC_SECRETS.access)).toBe("ACCESS1");
    expect(t.secrets.m.get(SIWC_SECRETS.refresh)).toBe("REFRESH1");
    expect(t.prefs.get(PREF_ISSUED_CLIENT_ID)).toBe("oaiapp_issued");
    expect(t.prefs.get<string>(PREF_HOST_ID)).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
    // no token in prefs
    expect(JSON.stringify([...t.prefs.m])).not.toMatch(/ACCESS1|REFRESH1/);
    expect((await t.auth.state()).ready).toBe(true);
  });

  test("missing plan-usage scope is rejected and nothing stored", async () => {
    const t = await loginWith({ scope: "openid profile email offline_access resource.invoke" });
    await expect(t.p).rejects.toThrow(/not granted/);
    expect(t.secrets.m.size).toBe(0);
  });

  test("refresh when near expiry rotates all values; fresh token is reused", async () => {
    const t = await loginWith();
    await t.p;
    expect(await t.auth.getAccessToken()).toBe("ACCESS1"); // valid for ~1h
    t.secrets.m.set(SIWC_SECRETS.expiresAt, String(Date.now() + 60_000)); // inside the 5 min skew
    expect(await t.auth.getAccessToken()).toBe("ACCESS2");
    expect(t.secrets.m.get(SIWC_SECRETS.refresh)).toBe("REFRESH2");
    const r = t.m.calls.filter((c) => c.body.get("grant_type") === "refresh_token");
    expect(r).toHaveLength(1);
    expect(r[0]!.body.get("client_id")).toBe("oaiapp_issued");
  });

  test("terminal refresh error clears tokens; transient error keeps them", async () => {
    const secrets = new MemSecrets();
    const prefs = new MemPrefs();
    prefs.set(PREF_CLIENT_ID, "oaiapp_x");
    for (const [k, v] of [[SIWC_SECRETS.access, "A"], [SIWC_SECRETS.refresh, "R"], [SIWC_SECRETS.expiresAt, "1"], [SIWC_SECRETS.scopes, SIWC.scope]] as const) secrets.m.set(k, v);
    const transient = new SiwcAuth({ secrets, prefs, env: {}, fetch: mockFetch({ token: () => ({ status: 503, json: {} }) }).f });
    await expect(transient.getAccessToken()).rejects.toThrow();
    expect(secrets.m.get(SIWC_SECRETS.refresh)).toBe("R");
    const dead = new SiwcAuth({ secrets, prefs, env: {}, fetch: mockFetch({ token: () => ({ status: 400, json: { error: "refresh_token_reused" } }) }).f });
    await expect(dead.getAccessToken()).rejects.toThrow(/sign-in expired/);
    expect(secrets.m.size).toBe(0);
  });

  test("logout revokes refresh token then deletes everything; keeps client and host ids", async () => {
    const t = await loginWith();
    await t.p;
    const res = await t.auth.logout();
    expect(res.revoked).toBe(true);
    const rev = t.m.calls.find((c) => c.url === "https://auth.openai.com/revoke")!;
    expect(Object.fromEntries(rev.body)).toEqual({ token: "REFRESH1", token_type_hint: "refresh_token", client_id: "oaiapp_issued" });
    expect(t.secrets.m.size).toBe(0);
    expect(t.prefs.get(PREF_ISSUED_CLIENT_ID)).toBe("oaiapp_issued");
    expect(t.prefs.get(PREF_HOST_ID)).toBeDefined();
  });

  test("logout without confirmed revocation still deletes tokens", async () => {
    const t = await loginWith();
    await t.p;
    const bad = new SiwcAuth({ secrets: t.secrets, prefs: t.prefs, env: {}, fetch: mockFetch({ revoke: () => 503 }).f });
    const res = await bad.logout({ retries: 1, sleep: async () => {} });
    expect(res.revoked).toBe(false);
    expect(t.secrets.m.size).toBe(0);
  });
});

describe("storage", () => {
  test("SQLite prefs never see tokens: login writes only ids", async () => {
    const db = openDb(join(mkdtempSync(join(tmpdir(), "roots-siwc-")), "roots.db"));
    const repos = makeRepos(db);
    const secrets = new MemSecrets();
    repos.prefs.set(PREF_CLIENT_ID, "dynamic_agent_client");
    const auth = new SiwcAuth({ secrets, prefs: repos.prefs, env: {}, fetch: mockFetch({ token: () => ({ json: { access_token: "ACCESS1", refresh_token: "REFRESH1", scope: SIWC.scope } }) }).f });
    await auth.hostId();
    repos.prefs.set(PREF_ISSUED_CLIENT_ID, "oaiapp_i");
    const rows = db.sqlite.query("select key, value_json from user_preferences").all() as { key: string; value_json: string }[];
    expect(rows.map((r) => r.key).sort()).toEqual([PREF_CLIENT_ID, PREF_HOST_ID, PREF_ISSUED_CLIENT_ID].sort());
    expect(JSON.stringify(rows)).not.toMatch(/ACCESS|REFRESH/);
  });
});

describe("cross-process lock", () => {
  const lockPath = () => join(mkdtempSync(join(tmpdir(), "roots-lock-")), "siwc.lock");
  const seed = () => {
    const secrets = new MemSecrets();
    secrets.m.set(SIWC_SECRETS.refresh, "R0");
    secrets.m.set(SIWC_SECRETS.access, "A0");
    secrets.m.set(SIWC_SECRETS.expiresAt, String(Date.now() - 1000));
    const prefs = new MemPrefs();
    prefs.set(PREF_ISSUED_CLIENT_ID, "client_x");
    return { secrets, prefs };
  };

  test("two instances sharing secrets and lock make one token request", async () => {
    const path = lockPath();
    const { secrets, prefs } = seed();
    secrets.m.set(SIWC_SECRETS.scopes, SIWC.scope);
    const m = mockFetch({ token: () => ({ json: { access_token: "A1", refresh_token: "R1", expires_in: 3600, scope: SIWC.scope } }) });
    const mk = () => new SiwcAuth({ secrets, prefs, env: { ROOTS_OPENAI_SIWC_CLIENT_ID: "client_x" }, fetch: m.f, lock: fileSiwcLock(path) });
    const [a, b] = await Promise.all([mk().getAccessToken(), mk().getAccessToken()]);
    expect([a, b]).toEqual(["A1", "A1"]);
    expect(m.calls.filter((c) => c.url === SIWC.tokenUrl).length).toBe(1);
  });

  test("a holder killed with SIGKILL does not block others", async () => {
    const path = lockPath();
    const child = Bun.spawn(["bun", "-e", `import { fileSiwcLock } from ${JSON.stringify(join(import.meta.dir, "../src/core/siwc.ts"))};
      fileSiwcLock(${JSON.stringify(path)}).run(async () => { console.log("held"); await new Promise((r) => { globalThis.keep = r; setInterval(() => {}, 1000); }); });`], { stdout: "pipe", stderr: "ignore" });
    const reader = child.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("held");
    // While held, a short wait fails with a clear error.
    await expect(fileSiwcLock(path, { timeoutMs: 150 }).run(async () => 1)).rejects.toThrow(/did not finish/);
    child.kill("SIGKILL");
    await child.exited;
    expect(await fileSiwcLock(path, { timeoutMs: 5000 }).run(async () => "ok")).toBe("ok");
  });

  test("logout waits for a renewal and nothing restores tokens afterwards", async () => {
    const path = lockPath();
    const { secrets, prefs } = seed();
    secrets.m.set(SIWC_SECRETS.scopes, SIWC.scope);
    const env = { ROOTS_OPENAI_SIWC_CLIENT_ID: "client_x" };
    const m = mockFetch({ token: () => ({ json: { access_token: "A1", refresh_token: "R1", expires_in: 3600, scope: SIWC.scope } }) });
    const a = new SiwcAuth({ secrets, prefs, env, fetch: m.f, lock: fileSiwcLock(path) });
    const b = new SiwcAuth({ secrets, prefs, env, fetch: m.f, lock: fileSiwcLock(path) });
    const r = a.getAccessToken().catch(() => "signed out"); // either order is fine: renewal first, or no token left
    await b.logout({ retries: 0 });
    await r;
    expect(secrets.m.has(SIWC_SECRETS.access)).toBe(false);
    expect(secrets.m.has(SIWC_SECRETS.refresh)).toBe(false);
  });
});
