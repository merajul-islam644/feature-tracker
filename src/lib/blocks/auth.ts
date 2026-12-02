// Session / token helpers around the Blocks SDK. UI calls these through
// `AuthProvider`; this file is the only place that talks to `blocksClient.auth`
// for login/callback/logout/session-claims work.

import type { BlocksOidcUserInfo } from "@seliseblocks/client";
import { blocksClient, clearAuthOverlay } from "./client";
import { isJwtExpired } from "./jwt";

const RETURN_TO_KEY = "blocks:returnTo";

// --- App-owned bearer tokens (explicit-token login mode) -------------------
//
// The FeatureTracker OIDC client runs as `client-type public` (the
// blocks-iam-sso-oidc-configuration recipe for browser clients), so IAM's
// idp.callback returns tokens IN THE RESPONSE BODY alongside the session
// cookie. The cookie keeps driving every ordinary API call unchanged; the
// captured bearer exists purely for surfaces that demand a JWT — today the
// platform's realtime NotificationHub (chat signals), which rejects
// cookie-only clients with 401 + www-authenticate: Bearer (verified live
// 2026-12-02).
//
// Storage: sessionStorage — survives reloads in the tab, dies with it.
// Standard SPA compromise: an XSS in this origin could read the tab's
// tokens, but nothing persists across browsers or sessions. `logout` and
// `completeLogin` clear it.

const ACCESS_TOKEN_KEY = "blocks:bearerAccess";
const REFRESH_TOKEN_KEY = "blocks:bearerRefresh";

function readStored(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStored(key: string, value: string | null): void {
  try {
    if (value) sessionStorage.setItem(key, value);
    else sessionStorage.removeItem(key);
  } catch {
    // Storage unavailable — tokens stay memory-only for this tab session.
  }
}

function clearStoredTokens(): void {
  writeStored(ACCESS_TOKEN_KEY, null);
  writeStored(REFRESH_TOKEN_KEY, null);
}

// Snapshot so the refresh flow can keep serving the in-memory token even
// when sessionStorage is unavailable.
let memoryAccess: string | null = null;
let memoryRefresh: string | null = null;

function storeTokens(access: string | null, refresh: string | null): void {
  memoryAccess = access;
  memoryRefresh = refresh;
  writeStored(ACCESS_TOKEN_KEY, access);
  writeStored(REFRESH_TOKEN_KEY, refresh);
}

function currentAccessToken(): string | null {
  return memoryAccess ?? readStored(ACCESS_TOKEN_KEY);
}

function currentRefreshToken(): string | null {
  return memoryRefresh ?? readStored(REFRESH_TOKEN_KEY);
}

// De-dupes concurrent refresh callers (chat signal + UI firing at once).
let refreshInFlight: Promise<string | null> | null = null;

async function refreshAccessToken(): Promise<string | null> {
  const refresh = currentRefreshToken();
  if (!refresh) return null;
  try {
    const response = (await blocksClient.auth.oidc.refreshToken({
      refreshToken: refresh,
      scope: "openid profile offline_access",
    })) as { access_token?: string; refresh_token?: string };
    if (!response.access_token) return null;
    storeTokens(response.access_token, response.refresh_token ?? refresh);
    return response.access_token;
  } catch {
    // Refresh rejected (expired/revoked) — the stored pair is dead.
    clearStoredTokens();
    memoryAccess = null;
    memoryRefresh = null;
    return null;
  }
}

/**
 * Resolves the best available bearer token for JWT-demanding surfaces:
 * the org-switch overlay token (pre-existing behavior), then the
 * callback-captured token, refreshing it once when expired. Concurrent
 * callers share one refresh call. `null` → no usable token; callers must
 * degrade (e.g. chat falls back to polling — the badge shows it).
 */
export async function getValidAccessToken(): Promise<string | undefined> {
  const overlay = await blocksClient.auth.accessToken();
  if (overlay) return overlay;

  const cached = currentAccessToken();
  if (cached && !isJwtExpired(cached)) return cached;

  if (!refreshInFlight) {
    refreshInFlight = refreshAccessToken().finally(() => {
      refreshInFlight = null;
    });
  }
  return (await refreshInFlight) ?? undefined;
}

// `startLogin` stashes the post-login destination, then triggers the hosted
// OIDC redirect. The SDK's `redirectToProvider` reads the OIDC config off
// `createBlocksClient`, so we don't pass it here.
export async function startLogin(returnTo: string = "/"): Promise<void> {
  try {
    sessionStorage.setItem(RETURN_TO_KEY, returnTo);
  } catch {
    // sessionStorage unavailable — fall through; default return is "/".
  }
  await blocksClient.auth.idp.redirectToProvider();
}

// `completeLogin` is called once from the `/login/callback` route. It hands
// the full callback URL (including `code` / `state` / error params) to the
// SDK so IAM can finish the flow. In the default cookie-only flow IAM sets
// the session cookie via `Set-Cookie` and returns no token in the body.
export async function completeLogin(
  callbackUrl: string
): Promise<{ ok: true; returnTo: string } | { ok: false; message: string }> {
  const returnTo = readReturnTo();
  // A fresh hosted session must never inherit a stale token overlay from a
  // previous login in this tab — drop it BEFORE IAM sets the new cookie.
  clearAuthOverlay();
  clearStoredTokens();
  memoryAccess = null;
  memoryRefresh = null;
  try {
    const response = await blocksClient.auth.idp.callback(callbackUrl);
    if ((response as { error?: unknown }).error) {
      return {
        ok: false,
        message:
          (response as { error_description?: string }).error_description ??
          (response as { error?: string }).error ??
          "Authentication failed.",
      };
    }
    // Explicit-token mode (public OIDC client): IAM returns tokens in the
    // callback body alongside the session cookie. Capture them for the
    // realtime hub; the cookie still drives all ordinary API calls, so a
    // token-less response is simply the cookie-only mode and nothing breaks.
    const body = response as {
      access_token?: string;
      accessToken?: string;
      refresh_token?: string;
      refreshToken?: string;
    };
    const access = body.access_token ?? body.accessToken;
    if (access) {
      storeTokens(access, body.refresh_token ?? body.refreshToken ?? null);
    }
    return { ok: true, returnTo };
  } catch (err) {
    return {
      ok: false,
      message:
        err instanceof Error ? err.message : "Authentication failed.",
    };
  }
}

// Confirms the session cookie is real by hitting `/iam/v4/auth/me`.
// Returns `null` if IAM says the caller is not authenticated.
//
// The status check is REQUIRED, not decoration: the gateway answers a
// DEAD session with HTTP 403 + an error body ("No policy grants access",
// verified live 2026-11-21), and the SDK's json() resolves that body
// instead of throwing — so trusting the body alone would mark a
// signed-out user as authenticated and the app would freeze on stale
// data with no way back. `isAuthenticated()` checks the raw response
// status first; only a genuinely ok /auth/me yields claims.
export async function fetchSessionClaims(): Promise<BlocksOidcUserInfo | null> {
  try {
    const alive = await blocksClient.auth.isAuthenticated();
    if (!alive) return null;
    return await blocksClient.auth.userInfo();
  } catch {
    return null;
  }
}

// Fetches the signed-in user's IAM roles. The Blocks OIDC userInfo payload
// does not include roles (those live on the IAM user record, not the OIDC
// claim set), so we hit `iam.me()` — the SDK-documented "current
// authenticated IAM account" endpoint that returns the signed-in user's
// own record including their roles. We deliberately do NOT use
// `iam.users.get(userId)`: that route reads any user by id and requires
// admin privileges, which causes a 403 for ordinary signed-in users (and
// breaks the role-gated UI for non-admins).
//
// The shape is intentionally loose: the SDK's response envelope is
// `{ data: { ... } }` for the data layer, and `roles` is an optional
// array. We never throw — a missing or malformed response becomes an
// empty array so the AuthProvider never blocks the UI on a role hiccup.
export async function fetchUserRoles(
  _userId: string | null | undefined,
): Promise<string[]> {
  // Argument kept for backward compatibility with earlier callers — IAM
  // resolves the user id from the session cookie for `iam.me()`, so we
  // ignore whatever id the caller passes.
  void _userId;
  try {
    const me = (await blocksClient.iam.me()) as {
      data?: { roles?: unknown };
    };
    const roles = me.data?.roles;
    if (!Array.isArray(roles)) return [];
    return roles.filter((r): r is string => typeof r === "string");
  } catch {
    // IAM hiccup — treat as "no roles" so the UI doesn't lock out on a
    // transient lookup failure. The next 5-minute poll / visibility
    // refresh will retry.
    return [];
  }
}

// Asks IAM to invalidate the current session cookie, then forgets it locally.
// Always returns; errors are swallowed because the local logout still succeeds.
export async function logout(): Promise<void> {
  // Drop the overlay session AND the captured bearer pair even if the
  // network call fails — the UI must never keep riding an old token after
  // a signed-out state.
  clearAuthOverlay();
  clearStoredTokens();
  memoryAccess = null;
  memoryRefresh = null;
  try {
    await blocksClient.auth.logout();
  } catch {
    // Ignore — the session cookie may already be gone.
  }
}

// (getValidAccessToken moved to the token-store section at the top of
// this file — it now serves the captured-bearer flow, not just the
// overlay stub.)

function readReturnTo(): string {
  try {
    const v = sessionStorage.getItem(RETURN_TO_KEY);
    if (v) sessionStorage.removeItem(RETURN_TO_KEY);
    return v && v.startsWith("/") ? v : "/";
  } catch {
    return "/";
  }
}
