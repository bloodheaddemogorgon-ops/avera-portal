import { createParentToken, readParentToken, verifyParentPassword } from "./parent-auth.mjs";

const encoder = new TextEncoder();
const maxBodyBytes = 4096;

async function digest(bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function bucket(secret, prefix, value) {
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const result = await crypto.subtle.sign("HMAC", key, encoder.encode(`${prefix}\0${value}`));
  return Array.from(new Uint8Array(result), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function readJsonBody(request) {
  if (!request.body) throw new SyntaxError("Missing request body.");
  const reader = request.body.getReader();
  const chunks = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > maxBodyBytes) {
      await reader.cancel();
      throw new RangeError("Request body is too large.");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

export function createParentHandler({ store, secret, allowedOrigin, trustCloudflareIp = false, now = () => Math.floor(Date.now() / 1000) }) {
  if (!(secret instanceof Uint8Array) || secret.length < 32) throw new TypeError("Parent session secret is not configured.");
  const originUrl = new URL(allowedOrigin);
  if (originUrl.origin !== allowedOrigin
    || (originUrl.protocol !== "https:"
      && !(originUrl.protocol === "http:" && ["localhost", "127.0.0.1"].includes(originUrl.hostname)))) {
    throw new TypeError("Parent portal origin must be an HTTPS origin.");
  }
  function response(request, status, data, extra = {}) {
    const headers = {
      "Cache-Control": "no-store",
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      Vary: "Origin",
      ...extra,
    };
    if (request.headers.get("origin") === allowedOrigin) {
      headers["Access-Control-Allow-Origin"] = allowedOrigin;
      headers["Access-Control-Allow-Headers"] = "authorization, content-type, apikey";
      headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
    }
    return new Response(data === null ? null : JSON.stringify(data), { status, headers });
  }
  return async function handle(request) {
    const origin = request.headers.get("origin");
    if (origin && origin !== allowedOrigin) return response(request, 403, { error: "Origin not allowed." });
    if (request.method === "OPTIONS") return response(request, 204, null);
    const path = new URL(request.url).pathname.replace(/\/+$/, "");
    try {
      if (request.method === "POST" && path.endsWith("/login")) {
        let body;
        try {
          body = await readJsonBody(request);
        } catch (error) {
          if (error instanceof RangeError) return response(request, 413, { error: "Request is too large." });
          if (error instanceof SyntaxError || error instanceof TypeError) return response(request, 400, { error: "Invalid request." });
          throw error;
        }
        const lrn = typeof body?.lrn === "string" ? body.lrn.trim() : "";
        const hasClassCode = body?.classCode !== undefined;
        const classCode = typeof body?.classCode === "string" ? body.classCode.trim().toLowerCase() : "";
        const password = typeof body?.password === "string" ? body.password : "";
        const mismatch = hasClassCode ? "LRN, password, or class code doesn't match." : "LRN or password doesn't match.";
        if (!/^\d{12}$/.test(lrn) || (hasClassCode && (!classCode || classCode.length > 100))
          || !password || password.length > 256) {
          return response(request, 401, { error: mismatch });
        }
        const ip = (trustCloudflareIp && request.headers.get("cf-connecting-ip")) || "unknown";
        const retry = await store.reserve(
          await bucket(secret, "account", lrn),
          await bucket(secret, "ip", ip.slice(0, 100)),
        );
        if (retry > 0) return response(request, 429, { error: "Too many sign-in attempts. Try again later." }, { "Retry-After": String(retry) });
        const credentials = await store.lookup(lrn, hasClassCode ? classCode : null);
        const matches = [];
        if (credentials.length === 0) await verifyParentPassword(password, null);
        for (const candidate of credentials) {
          if (await verifyParentPassword(password, candidate.password_hash)) matches.push(candidate);
        }
        if (matches.length > 1) {
          return response(request, 401, { error: "More than one class matches. Ask your teacher to reset a parent password and republish." });
        }
        if (matches.length === 0) return response(request, 401, { error: mismatch });
        const credential = matches[0];
        const issuedAt = now();
        const claims = {
          classCode: credential.class_code, lrn, version: credential.snapshot_version,
          nonce: crypto.randomUUID(), issuedAt, expiresAt: issuedAt + 3600,
        };
        const token = await createParentToken(claims, secret, issuedAt);
        const saved = await store.create(await digest(encoder.encode(token)), claims);
        if (!saved) return response(request, 401, { error: "Records changed. Sign in again." });
        return response(request, 200, { token });
      }
      if ((request.method === "GET" && path.endsWith("/session"))
        || (request.method === "POST" && path.endsWith("/logout"))) {
        const authorization = request.headers.get("authorization") || "";
        const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
        const claims = await readParentToken(token, secret, now());
        if (!claims) return response(request, 401, { error: "Your session has expired. Sign in again." });
        const tokenHash = await digest(encoder.encode(token));
        if (request.method === "POST") {
          await store.revoke(tokenHash);
          return response(request, 200, { signedOut: true });
        }
        const snapshot = await store.read(tokenHash);
        if (!snapshot) return response(request, 401, { error: "Your session has expired. Sign in again." });
        return response(request, 200, snapshot);
      }
      return response(request, 404, { error: "Not found." });
    } catch (error) {
      console.error("Parent portal request failed.", error instanceof Error ? error.name : "UnknownError");
      return response(request, 503, { error: "The parent portal is temporarily unavailable." });
    }
  };
}
