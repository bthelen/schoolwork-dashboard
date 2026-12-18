import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';

export type AccountType = 'parent' | 'student';

export interface Session {
  user: string;
  pass: string;
  accountType: AccountType;
  iat: number; // issued at, seconds
}

const SESSION_VERSION = 'v1';
const SESSION_INFO = 'sd-session-v1';
const SNAPSHOT_INFO = 'sd-snapshot-v1';
const ACCOUNT_KEY_INFO = 'sd-account-key-v1';

/** Parse a single secret or comma-separated secrets (first = active for encryption, any = accepted for decryption). */
export const parseSecrets = (raw: string | string[]): string[] =>
  (Array.isArray(raw) ? raw : raw.split(',')).map((s) => s.trim()).filter(Boolean);

const deriveKey = (secret: string, info: string): Buffer =>
  Buffer.from(hkdfSync('sha256', Buffer.from(secret, 'utf8'), Buffer.alloc(0), Buffer.from(info, 'utf8'), 32));

const seal = (plaintext: string, secret: string, info: string): string => {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', deriveKey(secret, info), iv);
  cipher.setAAD(Buffer.from(info, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${SESSION_VERSION}.${iv.toString('base64url')}.${tag.toString('base64url')}.${ct.toString('base64url')}`;
};

const open = (token: string, secrets: string[], info: string): { text: string; keyIndex: number } | null => {
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== SESSION_VERSION) return null;
  const [, ivB64, tagB64, ctB64] = parts;
  if (!ivB64 || !tagB64 || !ctB64) return null;
  const iv = Buffer.from(ivB64, 'base64url');
  const tag = Buffer.from(tagB64, 'base64url');
  const ct = Buffer.from(ctB64, 'base64url');
  if (iv.length !== 12 || tag.length !== 16) return null;

  for (let i = 0; i < secrets.length; i++) {
    try {
      const decipher = createDecipheriv('aes-256-gcm', deriveKey(secrets[i]!, info), iv);
      decipher.setAAD(Buffer.from(info, 'utf8'));
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
      return { text: plain, keyIndex: i };
    } catch {
      // try next rotated secret
    }
  }
  return null;
};

/** Encrypt Frontline credentials into a stateless AES-256-GCM cookie token. */
export const encryptSession = (s: Session, secrets: string | string[]): string => {
  const [primary] = parseSecrets(secrets);
  if (!primary) throw new Error('SESSION_SECRET is required');
  return seal(JSON.stringify(s), primary, SESSION_INFO);
};

export interface VerifiedSession {
  session: Session;
  /** True when decrypted with a non-primary (rotated) secret, so the cookie should be re-encrypted with the primary key. */
  rotated: boolean;
}

/** Decrypt and validate a session cookie. Returns null on tampering, wrong secret, or expiry. */
export const decryptSession = (
  token: string | undefined,
  secrets: string | string[],
  maxAgeSec: number,
  nowSec: number,
): VerifiedSession | null => {
  if (!token) return null;
  const keys = parseSecrets(secrets);
  if (keys.length === 0) return null;
  const opened = open(token, keys, SESSION_INFO);
  if (!opened) return null;
  try {
    const s = JSON.parse(opened.text) as Partial<Session>;
    if (typeof s.user !== 'string' || !s.user.trim()) return null;
    if (typeof s.pass !== 'string' || !s.pass) return null;
    if (s.accountType !== 'parent' && s.accountType !== 'student') return null;
    if (typeof s.iat !== 'number' || !Number.isFinite(s.iat)) return null;
    if (nowSec - s.iat > maxAgeSec || s.iat > nowSec + 60) return null;
    return {
      session: { user: s.user.trim(), pass: s.pass, accountType: s.accountType, iat: s.iat },
      rotated: opened.keyIndex > 0,
    };
  } catch {
    return null;
  }
};

/** Sliding session: re-issue once a day (or after secret rotation) so active users stay logged in. */
export const needsRenewal = (v: VerifiedSession, nowSec: number): boolean =>
  v.rotated || nowSec - v.session.iat > 24 * 3600;

/** Opaque, filesystem- and GCS-safe per-account identifier derived without storing the username in paths/logs. */
export const accountKey = (user: string, accountType: AccountType, secrets: string | string[]): string => {
  const [primary] = parseSecrets(secrets);
  if (!primary) throw new Error('SESSION_SECRET is required');
  return createHmac('sha256', deriveKey(primary, ACCOUNT_KEY_INFO))
    .update(`${accountType}:${user.trim().toLowerCase()}`)
    .digest('hex');
};

export const encryptSnapshot = (data: unknown, secrets: string | string[]): string => {
  const [primary] = parseSecrets(secrets);
  if (!primary) throw new Error('SESSION_SECRET is required');
  return seal(JSON.stringify(data), primary, SNAPSHOT_INFO);
};

export const decryptSnapshot = <T>(blob: string, secrets: string | string[]): T | null => {
  const keys = parseSecrets(secrets);
  if (keys.length === 0) return null;
  const opened = open(blob, keys, SNAPSHOT_INFO);
  if (!opened) return null;
  try {
    return JSON.parse(opened.text) as T;
  } catch {
    return null;
  }
};
