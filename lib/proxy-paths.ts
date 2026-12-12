// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Prefixes the proxy matches only so it can serve the key-server waiting page.
 * Outside that wait they skip the auth proxy entirely, exactly as if the matcher
 * excluded them; each route enforces its own auth where it needs any. Prefix
 * semantics mirror the matcher's negative lookahead.
 */
const AUTH_PROXY_EXEMPT_PREFIXES = [
  "/api/auth",
  "/api/setup",
  "/api/version",
  "/api/push/vapid-public-key",
  "/api/cron",
  "/login",
  "/denied",
] as const

export function isAuthProxyExempt(pathname: string): boolean {
  return AUTH_PROXY_EXEMPT_PREFIXES.some((prefix) => pathname.startsWith(prefix))
}

/**
 * Pages (and their unauthenticated API routes) the auth proxy allows without a session.
 *
 * `/login` and `/denied` skip the auth proxy entirely, as does all of `/api/auth/*`
 * (see `isAuthProxyExempt` above) — that's how the managed-admin
 * reset-password API route avoids the proxy's session gate. The invite-accept API
 * lives under `/api/accounts/invites/`, which is *not* broadly exempt (most of that
 * tree is admin-only), so its accept endpoint needs its own explicit entry here
 * alongside the page — otherwise `proxy.ts` 401s it before the route handler runs.
 *
 * `/setup`, `/reset-password`, and `/accept-invite` stay in the matcher (security
 * headers still apply) but must not bounce an unauthenticated visitor to login or
 * setup — the managed-admin first-login link and the invite-acceptance link both
 * land with the token in the URL fragment, which a redirect would drop.
 */
export function isSessionExemptPage(pathname: string): boolean {
  return (
    pathname === "/setup" ||
    pathname === "/reset-password" ||
    pathname === "/accept-invite" ||
    pathname === "/account-removed" ||
    pathname === "/api/accounts/invites/accept"
  )
}

/**
 * Pages an authenticated administrator may open before `setup_complete`.
 * The restore screen is one of them so the wizard's Person step can open it
 * without adding a wizard step. Everything else still returns to `/setup`.
 */
export function isPageAllowedBeforeSetupComplete(pathname: string): boolean {
  return pathname === "/setup" || pathname === "/admin/export"
}
