const encoder = new TextEncoder();
const dummyHash = `pbkdf2$210000$${"A".repeat(22)}==$${"A".repeat(43)}=`;
const maxSessionSeconds = 3600;

function decodeBase64(value) {
  const decoded = atob(value);
  return Uint8Array.from(decoded, (character) => character.charCodeAt(0));
}

function encodeBase64Url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBase64Url(value) {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) {
    throw new TypeError("Invalid base64url value.");
  }
  return decodeBase64(value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "="));
}

async function hmacKey(bytes, usages) {
  return crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, usages);
}

export async function verifyParentPassword(password, storedHash) {
  const format = /^pbkdf2\$([0-9]{6,7})\$([A-Za-z0-9+/]{22}==)\$([A-Za-z0-9+/]{43}=)$/;
  const match = typeof storedHash === "string" ? format.exec(storedHash) : null;
  const iterations = match ? Number(match[1]) : 0;
  const usable = Boolean(match) && iterations >= 100000 && iterations <= 1000000;
  const [, iterationText, saltText, expectedText] = usable ? match : format.exec(dummyHash);
  const validPassword = typeof password === "string" && password.length > 0 && password.length <= 256;
  const passwordBytes = encoder.encode(validPassword ? password : "");
  const passwordKey = await crypto.subtle.importKey("raw", passwordBytes, "PBKDF2", false, ["deriveBits"]);
  const actual = await crypto.subtle.deriveBits({
    name: "PBKDF2",
    hash: "SHA-256",
    salt: decodeBase64(saltText),
    iterations: Number(iterationText),
  }, passwordKey, 256);
  const actualKey = await hmacKey(actual, ["sign"]);
  const expectedKey = await hmacKey(decodeBase64(expectedText), ["verify"]);
  const challenge = encoder.encode("parent-password-verification");
  const signature = await crypto.subtle.sign("HMAC", actualKey, challenge);
  const matches = await crypto.subtle.verify("HMAC", expectedKey, signature, challenge);
  return usable && validPassword && matches;
}

function validateClaims(claims, now) {
  return claims && typeof claims === "object" && !Array.isArray(claims)
    && Object.keys(claims).length === 6
    && typeof claims.classCode === "string" && claims.classCode.length > 0 && claims.classCode.length <= 100
    && claims.classCode === claims.classCode.trim().toLowerCase()
    && typeof claims.lrn === "string" && /^\d{12}$/.test(claims.lrn)
    && typeof claims.version === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(claims.version)
    && typeof claims.nonce === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(claims.nonce)
    && Number.isSafeInteger(claims.issuedAt) && claims.issuedAt <= now + 60
    && Number.isSafeInteger(claims.expiresAt) && claims.expiresAt > now
    && claims.expiresAt > claims.issuedAt && claims.expiresAt <= claims.issuedAt + maxSessionSeconds;
}

async function sessionKey(secret, usages) {
  if (!(secret instanceof Uint8Array) || secret.length < 32) {
    throw new TypeError("A session secret of at least 32 bytes is required.");
  }
  return hmacKey(secret, usages);
}

export async function createParentToken(claims, secret, now = Math.floor(Date.now() / 1000)) {
  if (!validateClaims(claims, now)) throw new TypeError("Invalid parent session claims.");
  const payload = encodeBase64Url(encoder.encode(JSON.stringify(claims)));
  const signedValue = `v1.${payload}`;
  const signature = await crypto.subtle.sign("HMAC", await sessionKey(secret, ["sign"]), encoder.encode(signedValue));
  return `${signedValue}.${encodeBase64Url(new Uint8Array(signature))}`;
}

export async function readParentToken(token, secret, now = Math.floor(Date.now() / 1000)) {
  const key = await sessionKey(secret, ["verify"]);
  if (typeof token !== "string" || token.length > 2048) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  let signature;
  let payload;
  try {
    signature = decodeBase64Url(parts[2]);
    payload = decodeBase64Url(parts[1]);
  } catch (error) {
    if (error instanceof TypeError || error.name === "InvalidCharacterError") return null;
    throw error;
  }
  if (!await crypto.subtle.verify("HMAC", key, signature, encoder.encode(`${parts[0]}.${parts[1]}`))) return null;
  let claims;
  try {
    claims = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload));
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) return null;
    throw error;
  }
  return validateClaims(claims, now) ? claims : null;
}
