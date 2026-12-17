import type { AdminRole } from "./types.js";

export interface CloudflareAccessConfig {
  teamDomain: string;
  aud: string;
  defaultRole?: AdminRole;
  adminEmails?: string[];
  editorEmails?: string[];
}

interface JwtHeader {
  alg?: string;
  kid?: string;
}

interface AccessJwtPayload {
  iss?: string;
  aud?: string | string[];
  exp?: number;
  nbf?: number;
  email?: string;
  sub?: string;
}

interface AccessJwk extends JsonWebKey {
  kid?: string;
  kty?: string;
}

function decodeBase64UrlToBytes(input: string): Uint8Array {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeJwtJson<T>(segment: string): T {
  const bytes = decodeBase64UrlToBytes(segment);
  const text = new TextDecoder().decode(bytes);
  return JSON.parse(text) as T;
}

function normalizeTeamOrigin(teamDomain: string): string {
  const trimmed = teamDomain.trim().replace(/\/+$/, "");
  if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) {
    return trimmed;
  }
  return `https://${trimmed}`;
}

export async function verifyCloudflareAccessJwt(
  token: string,
  config: CloudflareAccessConfig,
  fetchFn: typeof globalThis.fetch = globalThis.fetch.bind(globalThis)
): Promise<{ actor: string; role: AdminRole }> {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new Error("Invalid Access JWT format.");
  }

  const [headerSeg, payloadSeg, sigSeg] = parts;
  const header = decodeJwtJson<JwtHeader>(headerSeg);
  if (header.alg !== "RS256" || !header.kid) {
    throw new Error("Unsupported Access JWT algorithm or missing kid.");
  }

  const payload = decodeJwtJson<AccessJwtPayload>(payloadSeg);
  const teamOrigin = normalizeTeamOrigin(config.teamDomain);

  if (payload.iss !== teamOrigin) {
    throw new Error("Access JWT issuer mismatch.");
  }

  const audList = Array.isArray(payload.aud) ? payload.aud : payload.aud ? [payload.aud] : [];
  if (!audList.includes(config.aud)) {
    throw new Error("Access JWT audience mismatch.");
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || nowSec >= payload.exp) {
    throw new Error("Access JWT expired.");
  }
  if (typeof payload.nbf === "number" && nowSec < payload.nbf) {
    throw new Error("Access JWT is not yet valid.");
  }

  const certsRes = await fetchFn(`${teamOrigin}/cdn-cgi/access/certs`, {
    headers: { Accept: "application/json" },
  });
  if (!certsRes.ok) {
    throw new Error(`Failed to fetch Access certs (HTTP ${certsRes.status}).`);
  }

  const certs = (await certsRes.json()) as { keys?: AccessJwk[] };
  const keys = Array.isArray(certs.keys) ? certs.keys : [];
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    throw new Error("Access signing key not found in JWKS.");
  }

  const cryptoKey = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"]
  );

  const signingInput = new TextEncoder().encode(`${headerSeg}.${payloadSeg}`);
  const signature = decodeBase64UrlToBytes(sigSeg);
  const verified = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    signature as unknown as BufferSource,
    signingInput as unknown as BufferSource
  );
  if (!verified) {
    throw new Error("Invalid Access JWT signature.");
  }

  const actor = (payload.email ?? payload.sub ?? "cloudflare-access").toLowerCase();
  const adminEmails = (config.adminEmails ?? []).map((e) => e.toLowerCase());
  const editorEmails = (config.editorEmails ?? []).map((e) => e.toLowerCase());

  let role: AdminRole = config.defaultRole ?? "admin";
  if (adminEmails.includes(actor)) {
    role = "admin";
  } else if (editorEmails.includes(actor)) {
    role = "editor";
  }

  return { actor, role };
}
