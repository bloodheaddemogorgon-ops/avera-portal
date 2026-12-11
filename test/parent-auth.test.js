"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");

const parentAuth = import(pathToFileURL(path.join(__dirname, "..", "supabase", "functions", "_shared", "parent-auth.mjs")).href);
const parentHandler = import(pathToFileURL(path.join(__dirname, "..", "supabase", "functions", "_shared", "parent-handler.mjs")).href);

test("parent password verification matches the existing generated password format", async () => {
  const { verifyParentPassword } = await parentAuth;
  const salt = Buffer.alloc(16, 7);
  const derived = crypto.pbkdf2Sync("fictional-password", salt, 210000, 32, "sha256");
  const hash = `pbkdf2$210000$${salt.toString("base64")}$${derived.toString("base64")}`;
  assert.equal(await verifyParentPassword("fictional-password", hash), true);
  assert.equal(await verifyParentPassword("wrong-password", hash), false);
  assert.equal(await verifyParentPassword("fictional-password", ""), false);
  assert.equal(await verifyParentPassword("fictional-password", hash.replace("210000", "9999999")), false);
  assert.equal(await verifyParentPassword("", hash), false);
});

test("parent session tokens reject tampering, expiry and invalid claims", async () => {
  const { createParentToken, readParentToken } = await parentAuth;
  const secret = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
  const claims = {
    classCode: "g5-fictional",
    lrn: "123456789012",
    version: "00000000-0000-4000-8000-000000000001",
    nonce: "00000000-0000-4000-8000-000000000002",
    issuedAt: 1000,
    expiresAt: 1100,
  };
  const token = await createParentToken(claims, secret, 1000);
  assert.deepEqual(await readParentToken(token, secret, 1050), claims);
  assert.equal(await readParentToken(token, secret, 1100), null);
  assert.equal(await readParentToken(`${token.slice(0, -2)}AA`, secret, 1050), null);
  assert.equal(await readParentToken("v1.invalid.!", secret, 1050), null);
  assert.equal(await readParentToken(token, new Uint8Array(32).fill(9), 1050), null);
  await assert.rejects(createParentToken({ ...claims, expiresAt: 5000 }, secret, 1000), TypeError);
  await assert.rejects(createParentToken(claims, new Uint8Array(8), 1000), TypeError);
});

test("parent sign-in scopes sessions, throttles attempts and revokes sign-out", async () => {
  const { createParentHandler } = await parentHandler;
  const salt = Buffer.alloc(16, 7);
  const hash = `pbkdf2$210000$${salt.toString("base64")}$${crypto.pbkdf2Sync("fictional-password", salt, 210000, 32, "sha256").toString("base64")}`;
  let version = "00000000-0000-4000-8000-000000000001";
  let limited = false;
  const sessions = new Map();
  const store = {
    async reserve() { return limited ? 90 : 0; },
    async lookup(lrn, code) {
      return (!code || code === "class-a") && lrn === "123456789012"
        ? [{ class_code: "class-a", password_hash: hash, snapshot_version: version }] : [];
    },
    async create(tokenHash, claims) { sessions.set(tokenHash, claims); return claims.version === version; },
    async read(tokenHash) {
      const claims = sessions.get(tokenHash);
      return claims && claims.version === version ? { learners: [{ id: "S1" }] } : null;
    },
    async revoke(tokenHash) { sessions.delete(tokenHash); },
  };
  const handle = createParentHandler({ store, secret: new Uint8Array(32).fill(1), allowedOrigin: "https://parents.example.test" });
  const request = (endpoint, method, body, token, origin = "https://parents.example.test") => new Request(`https://api.example.test/parent-portal/${endpoint}`, {
    method,
    headers: { Origin: origin, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const credentials = { lrn: "123456789012", password: "fictional-password" };
  const invalid = await handle(request("login", "POST", { ...credentials, password: "wrong" }));
  assert.equal(invalid.status, 401);
  const unknown = await handle(request("login", "POST", { ...credentials, lrn: "123456789013" }));
  assert.deepEqual(await unknown.json(), await invalid.json());
  const login = await handle(request("login", "POST", credentials));
  assert.equal(login.status, 200);
  assert.equal((await handle(request("login", "POST", { ...credentials, classCode: "CLASS-A" }))).status, 200);
  assert.equal((await handle(request("login", "POST", { ...credentials, classCode: "wrong-class" }))).status, 401);
  assert.equal(login.headers.get("access-control-allow-origin"), "https://parents.example.test");
  const { token } = await login.json();
  assert.deepEqual(await (await handle(request("session", "GET", null, token))).json(), { learners: [{ id: "S1" }] });
  version = "00000000-0000-4000-8000-000000000003";
  assert.equal((await handle(request("session", "GET", null, token))).status, 401);
  const next = await handle(request("login", "POST", credentials));
  const nextToken = (await next.json()).token;
  assert.equal((await handle(request("logout", "POST", null, nextToken))).status, 200);
  assert.equal((await handle(request("session", "GET", null, nextToken))).status, 401);
  limited = true;
  const throttled = await handle(request("login", "POST", credentials));
  assert.equal(throttled.status, 429);
  assert.equal(throttled.headers.get("retry-after"), "90");
  assert.equal((await handle(request("login", "POST", credentials, null, "https://wrong.example.test"))).status, 403);
});

test("parent sign-in uses the password to select a class and rejects ambiguous matches", async () => {
  const { createParentHandler } = await parentHandler;
  const makeHash = (password, saltByte) => {
    const salt = Buffer.alloc(16, saltByte);
    return `pbkdf2$210000$${salt.toString("base64")}$${crypto.pbkdf2Sync(password, salt, 210000, 32, "sha256").toString("base64")}`;
  };
  const candidates = [
    { class_code: "class-a", password_hash: makeHash("password-a", 1), snapshot_version: "00000000-0000-4000-8000-000000000001" },
    { class_code: "class-b", password_hash: makeHash("password-b", 2), snapshot_version: "00000000-0000-4000-8000-000000000002" },
  ];
  const sessions = new Map();
  const store = {
    async reserve() { return 0; },
    async lookup(lrn, code) {
      return lrn === "123456789012" ? candidates.filter((candidate) => !code || candidate.class_code === code) : [];
    },
    async create(tokenHash, claims) { sessions.set(tokenHash, claims); return true; },
    async read(tokenHash) { return { classCode: sessions.get(tokenHash).classCode }; },
  };
  const handle = createParentHandler({ store, secret: new Uint8Array(32).fill(1), allowedOrigin: "https://parents.example.test" });
  const login = (password) => handle(new Request("https://api.example.test/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ lrn: "123456789012", password }),
  }));
  for (const [password, classCode] of [["password-a", "class-a"], ["password-b", "class-b"]]) {
    const response = await login(password);
    assert.equal(response.status, 200);
    const { token } = await response.json();
    const session = await handle(new Request("https://api.example.test/session", { headers: { Authorization: `Bearer ${token}` } }));
    assert.deepEqual(await session.json(), { classCode });
  }
  candidates[1].password_hash = makeHash("password-a", 3);
  const ambiguous = await login("password-a");
  assert.equal(ambiguous.status, 401);
  assert.match((await ambiguous.json()).error, /reset a parent password and republish/);
});

test("parent rate limiting ignores client IP headers unless the proxy is trusted", async () => {
  const { createParentHandler } = await parentHandler;
  const buckets = [];
  const store = {
    async reserve(account, ip) { buckets.push({ account, ip }); return 1; },
  };
  const options = { store, secret: new Uint8Array(32).fill(1), allowedOrigin: "https://parents.example.test" };
  const makeRequest = (ip) => new Request("https://api.example.test/parent-portal/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({ lrn: "123456789012", classCode: "class-a", password: "fictional-password" }),
  });
  const untrusted = createParentHandler(options);
  await untrusted(makeRequest("192.0.2.1"));
  await untrusted(makeRequest("192.0.2.2"));
  assert.equal(buckets[0].ip, buckets[1].ip);
  await untrusted(new Request("https://api.example.test/parent-portal/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ lrn: "123456789012", password: "fictional-password" }),
  }));
  assert.equal(buckets[0].account, buckets[2].account);
  const trusted = createParentHandler({ ...options, trustCloudflareIp: true });
  await trusted(makeRequest("192.0.2.1"));
  await trusted(makeRequest("192.0.2.2"));
  assert.notEqual(buckets[3].ip, buckets[4].ip);
});
