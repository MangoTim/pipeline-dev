// Secret-at-rest envelope (AES-256-GCM).
//
// The Entra client secret used to live in `sso_config.client_secret` as
// plaintext — readable by anyone with a database dump, a backup file, or
// a `psql` session. It is now sealed with a key derived from
// SSO_COOKIE_SECRET, so a stolen database file (or a leaked backup)
// no longer hands over the credentials.
//
// The key is derived with HKDF-SHA256 and a fixed info label, which
// domain-separates it from the same secret's use as an HMAC key for the
// session cookies: a signing key and an encryption key derived from one
// secret should never be the same bytes.
//
// Wire format:  enc:v1:<base64( iv[12] || tag[16] || ciphertext )>
//
// Legacy rows (plaintext, no prefix) are still readable — decryptSecret
// returns them unchanged — and are migrated to the sealed format on boot.
// A deployment that rotates SSO_COOKIE_SECRET must re-enter the client
// secret afterwards: the old ciphertext cannot be unsealed with the new
// key. This is called out in the RUNBOOK.

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { COOKIE_SECRET } from './cookieSecret.ts';

const PREFIX = 'enc:v1:';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

/** HKDF-SHA256(COOKIE_SECRET, info='sso-client-secret:v1') → 32 bytes. */
function deriveKey(): Buffer {
  const out = hkdfSync(
    'sha256',
    Buffer.from(COOKIE_SECRET),
    Buffer.from('hk-engg-intranet'),
    Buffer.from('sso-client-secret:v1'),
    KEY_BYTES
  );
  return Buffer.from(out);
}

/** Is this value already sealed? */
export function isEncrypted(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.startsWith(PREFIX);
}

/** Seal a secret. Returns the ciphertext envelope, never the plaintext. */
export function encryptSecret(plaintext: string): string {
  if (!plaintext) return '';
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', deriveKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + Buffer.concat([iv, tag, ciphertext]).toString('base64');
}

/** Unseal a secret. A value without the envelope prefix is treated as
 *  legacy plaintext and returned as-is. */
export function decryptSecret(stored: string | null | undefined): string {
  if (!stored) return '';
  if (!isEncrypted(stored)) return stored;
  const raw = Buffer.from(stored.slice(PREFIX.length), 'base64');
  if (raw.length < IV_BYTES + TAG_BYTES) {
    throw new Error('sealed secret is truncated — re-enter the client secret');
  }
  const iv = raw.subarray(0, IV_BYTES);
  const tag = raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const ciphertext = raw.subarray(IV_BYTES + TAG_BYTES);
  try {
    const decipher = createDecipheriv('aes-256-gcm', deriveKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch (e) {
    throw new Error(
      'could not unseal the stored client secret — SSO_COOKIE_SECRET has probably ' +
      'changed since it was saved. Re-enter the client secret on /admin/sso. ' +
      `(${e instanceof Error ? e.message : String(e)})`
    );
  }
}
