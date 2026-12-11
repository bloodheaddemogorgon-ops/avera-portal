import { createParentHandler } from "../_shared/parent-handler.mjs";

const supabaseUrl = Deno.env.get("SUPABASE_URL");
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const sessionSecret = Deno.env.get("PARENT_SESSION_SECRET");
const allowedOrigin = Deno.env.get("PARENT_PORTAL_ORIGIN");
const trustCloudflareIp = Deno.env.get("PARENT_TRUST_CLOUDFLARE_IP") === "true";

if (!supabaseUrl || !serviceKey || !sessionSecret || !allowedOrigin
  || !/^[A-Za-z0-9_-]{43,}$/.test(sessionSecret) || sessionSecret.length % 4 === 1) {
  throw new Error("Parent portal server configuration is incomplete.");
}
const decodedSecret = atob(sessionSecret.replace(/-/g, "+").replace(/_/g, "/")
  .padEnd(Math.ceil(sessionSecret.length / 4) * 4, "="));
const secret = Uint8Array.from(decodedSecret, (character) => character.charCodeAt(0));

async function rpc(name: string, parameters: Record<string, unknown>) {
  const result = await fetch(`${supabaseUrl}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: {
      apikey: serviceKey!,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(parameters),
  });
  if (!result.ok) throw new Error("Parent database request failed.");
  const body = await result.text();
  return body ? JSON.parse(body) : null;
}

const store = {
  async reserve(accountHash: string, ipHash: string) {
    const result = await rpc("reserve_parent_login", { p_account_hash: accountHash, p_ip_hash: ipHash });
    if (!Number.isInteger(result) || result < 0) throw new Error("Invalid rate limit response.");
    return result;
  },
  async lookup(lrn: string, classCode: string | null) {
    const result = await rpc("lookup_parent_credentials", { p_lrn: lrn, p_class_code: classCode });
    if (!Array.isArray(result) || result.some((item) =>
      !item || typeof item.class_code !== "string" || typeof item.password_hash !== "string"
      || typeof item.snapshot_version !== "string")) throw new Error("Invalid credential response.");
    return result;
  },
  async create(tokenHash: string, claims: { classCode: string; lrn: string; version: string; expiresAt: number }) {
    const result = await rpc("create_parent_session", {
      p_token_hash: tokenHash,
      p_class_code: claims.classCode,
      p_lrn: claims.lrn,
      p_snapshot_version: claims.version,
      p_expires_at: new Date(claims.expiresAt * 1000).toISOString(),
    });
    if (typeof result !== "boolean") throw new Error("Invalid session response.");
    return result;
  },
  async read(tokenHash: string) {
    return await rpc("read_parent_session", { p_token_hash: tokenHash });
  },
  async revoke(tokenHash: string) {
    await rpc("revoke_parent_session", { p_token_hash: tokenHash });
  },
};

Deno.serve(createParentHandler({ store, secret, allowedOrigin, trustCloudflareIp }));
