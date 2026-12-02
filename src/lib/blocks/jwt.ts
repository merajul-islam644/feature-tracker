// Minimal JWT helpers for the explicit-token login mode. The scaffold
// ships these for tenants whose OIDC config returns bearer tokens in the
// idp.callback body — Lattice now runs in exactly that mode (client-type
// public per the blocks-iam-sso-oidc-configuration recipe), so
// `completeLogin` captures tokens and these helpers decide expiry.
//
// Deliberately verification-free: the payload is only read for `exp` /
// identity display, never trusted for authorization — the API validates
// the signature on every call. Decoding failure → null, never a throw.

export interface JwtPayload {
  exp?: number;
  sub?: string;
  [claim: string]: unknown;
}

export function decodeJwtPayload(token: string): JwtPayload | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    // Base64url → base64 → decode. `atob` handles the JWT's ASCII-safe
    // payload; unicode claims would need an extra decodeURIComponent pass
    // we don't need (we only read exp/sub).
    const base64 = parts[1]!.replace(/-/g, "+").replace(/_/g, "/");
    const json = atob(base64);
    return JSON.parse(decodeURIComponent(escape(json))) as JwtPayload;
  } catch {
    return null;
  }
}

/** True when the token decodes and its `exp` is within `leewayMs` of now. */
export function isJwtExpired(token: string, leewayMs = 30_000): boolean {
  const payload = decodeJwtPayload(token);
  if (!payload || typeof payload.exp !== "number") return true;
  return Date.now() >= payload.exp * 1000 - leewayMs;
}
