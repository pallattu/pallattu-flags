import { createHmac, createPublicKey, createVerify, timingSafeEqual, type JsonWebKeyInput, type KeyObject } from "node:crypto";
import type { AdminRole, OidcConfig } from "../types.js";

interface JwtHeader {
  alg?: string;
  kid?: string;
  typ?: string;
}

interface JwtClaims {
  iss?: string;
  sub?: string;
  aud?: string | string[];
  exp?: number;
  nbf?: number;
  email?: string;
  preferred_username?: string;
  [key: string]: unknown;
}

interface JwkEntry {
  kid?: string;
  alg?: string;
  use?: string;
  kty?: string;
  [key: string]: unknown;
}

export interface VerifiedOidcIdentity {
  actor: string;
  role: AdminRole;
  claims: JwtClaims;
}

function decodeBase64Url(segment: string): Buffer {
  const padded = segment.replace(/-/g, "+").replace(/_/g, "/");
  const mod = padded.length % 4;
  const normalized = mod === 0 ? padded : padded + "=".repeat(4 - mod);
  return Buffer.from(normalized, "base64");
}

function decodeJsonSegment<T>(segment: string): T {
  const raw = decodeBase64Url(segment).toString("utf8");
  return JSON.parse(raw) as T;
}

function extractRolesFromClaim(claimVal: unknown): string[] {
  if (typeof claimVal === "string") {
    return claimVal
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (Array.isArray(claimVal)) {
    return claimVal.filter((v): v is string => typeof v === "string");
  }
  return [];
}

/**
 * Pure Node 22 crypto JWT/OIDC verifier supporting HS256, RS256, and ES256.
 */
export class OidcVerifier {
  private readonly config: OidcConfig;
  private cachedJwks: JwkEntry[] = [];
  private jwksFetchedAt = 0;
  private resolvedJwksUri: string | undefined;

  constructor(config: OidcConfig) {
    this.config = config;
    this.resolvedJwksUri = config.jwksUri;
  }

  looksLikeJwt(token: string): boolean {
    const parts = token.split(".");
    return parts.length === 3 && parts.every((p) => p.length > 0);
  }

  async verify(token: string): Promise<VerifiedOidcIdentity> {
    const parts = token.split(".");
    if (parts.length !== 3) {
      throw new Error("Invalid JWT format.");
    }

    const [encodedHeader, encodedPayload, encodedSig] = parts;
    const header = decodeJsonSegment<JwtHeader>(encodedHeader);
    const claims = decodeJsonSegment<JwtClaims>(encodedPayload);
    const signingInput = `${encodedHeader}.${encodedPayload}`;
    const signature = decodeBase64Url(encodedSig);

    const alg = header.alg ?? "";
    if (alg === "HS256") {
      if (!this.config.hmacSecret) {
        throw new Error("HS256 secret is not configured.");
      }
      const expected = createHmac("sha256", this.config.hmacSecret)
        .update(signingInput)
        .digest();
      if (
        signature.length !== expected.length ||
        !timingSafeEqual(signature, expected)
      ) {
        throw new Error("Invalid HS256 JWT signature.");
      }
    } else if (alg === "RS256" || alg === "ES256") {
      const jwk = await this.findJwk(header.kid);
      const keyObj: KeyObject = createPublicKey({
        key: jwk as JsonWebKeyInput["key"],
        format: "jwk",
      });
      const verifier = createVerify("SHA256");
      verifier.update(signingInput);
      verifier.end();
      const verifyOpts =
        alg === "ES256" ? { key: keyObj, dsaEncoding: "ieee-p1363" as const } : keyObj;
      if (!verifier.verify(verifyOpts, signature)) {
        throw new Error(`Invalid ${alg} JWT signature.`);
      }
    } else {
      throw new Error(`Unsupported JWT algorithm "${alg}".`);
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof claims.exp === "number" && nowSec >= claims.exp) {
      throw new Error("JWT has expired.");
    }
    if (typeof claims.nbf === "number" && nowSec < claims.nbf) {
      throw new Error("JWT is not valid yet.");
    }
    if (this.config.issuer && claims.iss !== this.config.issuer) {
      throw new Error("JWT issuer mismatch.");
    }
    if (this.config.audience) {
      const audList = Array.isArray(claims.aud)
        ? claims.aud
        : typeof claims.aud === "string"
          ? [claims.aud]
          : [];
      if (!audList.includes(this.config.audience)) {
        throw new Error("JWT audience mismatch.");
      }
    }

    const role = this.mapRole(claims);
    const actor =
      (typeof claims.email === "string" && claims.email) ||
      (typeof claims.preferred_username === "string" && claims.preferred_username) ||
      (typeof claims.sub === "string" && claims.sub) ||
      "oidc-user";

    return { actor, role, claims };
  }

  private mapRole(claims: JwtClaims): AdminRole {
    const claimCandidates = this.config.roleClaim
      ? [claims[this.config.roleClaim]]
      : [claims.groups, claims.roles, claims.role];

    const tokens = new Set<string>();
    for (const candidate of claimCandidates) {
      for (const item of extractRolesFromClaim(candidate)) {
        tokens.add(item);
      }
    }

    const adminGroups = this.config.adminGroups ?? ["admin", "admins", "pallattu-admins"];
    const editorGroups = this.config.editorGroups ?? ["editor", "editors", "pallattu-editors"];

    if (adminGroups.some((g) => tokens.has(g))) {
      return "admin";
    }
    if (editorGroups.some((g) => tokens.has(g))) {
      return "editor";
    }
    return "viewer";
  }

  private async findJwk(kid: string | undefined): Promise<JwkEntry> {
    const now = Date.now();
    const cacheStale = now - this.jwksFetchedAt > 5 * 60 * 1000;

    if (this.cachedJwks.length === 0 || cacheStale) {
      await this.refreshJwks();
    }

    let match = this.matchKid(kid);
    if (!match && kid) {
      await this.refreshJwks();
      match = this.matchKid(kid);
    }
    if (!match) {
      throw new Error(`No matching JWK found for kid "${kid ?? ""}".`);
    }
    return match;
  }

  private matchKid(kid: string | undefined): JwkEntry | undefined {
    if (kid) {
      return this.cachedJwks.find((k) => k.kid === kid);
    }
    return this.cachedJwks[0];
  }

  private async refreshJwks(): Promise<void> {
    let jwksUri = this.resolvedJwksUri;
    if (!jwksUri && this.config.issuer) {
      const issuerBase = this.config.issuer.replace(/\/+$/, "");
      const discRes = await fetch(`${issuerBase}/.well-known/openid-configuration`);
      if (!discRes.ok) {
        throw new Error(`OIDC discovery failed with HTTP ${discRes.status}`);
      }
      const disc = (await discRes.json()) as { jwks_uri?: string };
      if (!disc.jwks_uri) {
        throw new Error("OIDC discovery document missing jwks_uri.");
      }
      jwksUri = disc.jwks_uri;
      this.resolvedJwksUri = jwksUri;
    }

    if (!jwksUri) {
      throw new Error("Neither jwksUri nor issuer is configured for OIDC.");
    }

    const res = await fetch(jwksUri);
    if (!res.ok) {
      throw new Error(`JWKS fetch failed with HTTP ${res.status}`);
    }
    const payload = (await res.json()) as { keys?: JwkEntry[] };
    this.cachedJwks = payload.keys ?? [];
    this.jwksFetchedAt = Date.now();
  }
}
