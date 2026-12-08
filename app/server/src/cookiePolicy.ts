// Cookie `Secure`-flag policy.
//
// The session cookies (sso_session, local_session, local_admin, sso_state,
// sso_pkce) are marked `Secure` so a browser never sends them back over
// plain HTTP. That is the right default for a production deployment behind
// a TLS-terminating proxy.
//
// It is also a foot-gun for a POC: a browser DISCARDS a `Secure` cookie it
// receives over http://, so on a plain-HTTP deployment (the reference run
// command binds port 8093 with no proxy in front) the sign-in appears to
// succeed, the cookie is dropped, and every subsequent admin request comes
// back 401 "admin session required". The symptom looks like a broken
// authorisation check rather than a transport detail.
//
// So the flag follows the scheme the request actually arrived on:
//
//   COOKIE_SECURE=auto     (default) — Secure iff the request was HTTPS
//   COOKIE_SECURE=always   — always Secure (recommended in production)
//   COOKIE_SECURE=never    — never Secure (debugging only)
//
// "The request was HTTPS" is decided by Express's `req.secure`, which
// requires `app.set('trust proxy', true)` so that the X-Forwarded-Proto
// header set by the reverse proxy is honoured, and by the header itself as
// a fallback.
//
// The reverse proxy MUST forward X-Forwarded-Proto. nginx does this by
// default with `proxy_set_header X-Forwarded-Proto $scheme;` — see RUNBOOK
// Section 7.

import type { Request } from 'express';

export type CookieSecureMode = 'auto' | 'always' | 'never';

export function cookieSecureMode(): CookieSecureMode {
  const raw = (process.env.COOKIE_SECURE || 'auto').trim().toLowerCase();
  if (raw === 'always' || raw === 'never') return raw;
  return 'auto';
}

/** True when the client reached this server over HTTPS. */
export function isSecureRequest(req: Request): boolean {
  const mode = cookieSecureMode();
  if (mode === 'always') return true;
  if (mode === 'never') return false;
  // req.secure is true when Express trusts the proxy and the
  // X-Forwarded-Proto header says https.
  if ((req as { secure?: boolean }).secure) return true;
  const raw = req.headers['x-forwarded-proto'];
  const proto = String(Array.isArray(raw) ? raw[0] : raw || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return proto === 'https';
}

/** The value to pass to the cookie writer as `secure`. */
export function cookieSecure(req: Request): boolean {
  return isSecureRequest(req);
}
