// Single source of truth for the secret used to sign + verify sso_session
// and local_admin cookies. Both sso.ts (signs in /api/sso/callback) and
// index.ts (verifies in requireSignedIn / requireAdmin / sso/admin
// routes) import this so the default literal lives in exactly one place.
//
// Without this, the two modules used to ship with different default
// literals ('dev-only-not-secure-change-me' vs 'demo-sso-cookie-secret-
// change-me') — a cookie signed by sso.ts would fail verification in
// index.ts when SSO_COOKIE_SECRET was unset, so SSO-signed-in admins
// could sign in (via /api/auth/session, which uses sso.ts's secret) but
// couldn't reach the admin API (which uses index.ts's). Symptom: every
// admin CRUD endpoint returned 401 for SSO admins.
//
// Production must set SSO_COOKIE_SECRET. The default here only exists
// so dev / test setups boot without crashing.
//
// The default literal is PUBLISHED in the delivered source. A session
// cookie signed with it can therefore be forged by anyone who has read
// this repository — which is why the server refuses to boot in
// production without a real secret instead of silently running with the
// fallback.

const DEV_FALLBACK = 'dev-only-not-secure-change-me';

function resolveSecret(): Uint8Array {
  const raw = (process.env.SSO_COOKIE_SECRET || '').trim();

  if (!raw || raw === DEV_FALLBACK) {
    if (process.env.NODE_ENV === 'production') {
      console.error([
        '',
        'FATAL: SSO_COOKIE_SECRET is not set, or is the published development default.',
        '',
        '  This secret signs the sso_session, sso_state and local_admin cookies.',
        '  The built-in fallback is in the delivered source, so any session signed',
        '  with it can be forged by anyone who has read the code — the server',
        '  therefore refuses to start in production without a real secret.',
        '',
        '  Generate one and pass it to the container:',
        '',
        '    openssl rand -base64 48',
        '',
        '    podman run ... -e SSO_COOKIE_SECRET="$(openssl rand -base64 48)" ...',
        '',
        '  See SOW Section 6.1 and RUNBOOK Section 4 for the full run command.',
        ''
      ].join('\n'));
      process.exit(1);
    }
    // Dev / test: fall back so the stack boots without extra setup.
    return new TextEncoder().encode(DEV_FALLBACK);
  }

  return new TextEncoder().encode(raw);
}

export const COOKIE_SECRET: Uint8Array = resolveSecret();
