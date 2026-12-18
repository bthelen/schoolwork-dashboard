import { parseSecrets, type AccountType } from './auth/session.js';
import type { Credentials } from './scraper/frontline-http.js';

const env = process.env;
const isProd = env.NODE_ENV === 'production';

const devCreds = (): Credentials | null => {
  if (isProd || !env.FRONTLINE_USER || !env.FRONTLINE_PASS) return null;
  const accountType: AccountType = env.FRONTLINE_ACCOUNT_TYPE === 'student' ? 'student' : 'parent';
  return { user: env.FRONTLINE_USER, pass: env.FRONTLINE_PASS, accountType };
};

export const config = {
  port: Number(env.PORT ?? 8080),
  isProd,
  /** One 32+ char secret, or comma-separated secrets (first = active, rest = accepted during key rotation). */
  sessionSecret: env.SESSION_SECRET ?? '',
  /** Local-only one-click dev login using FRONTLINE_USER/FRONTLINE_PASS (always disabled in production). */
  devCreds: devCreds(),
  snapshotBucket: env.SNAPSHOT_BUCKET ?? '', // GCS bucket; local directory used when empty
  snapshotDir: env.SNAPSHOT_DIR ?? 'data/snapshots',
  staleMs: 30 * 60_000,
  minRefreshGapMs: 60_000,
  maxConcurrentScrapes: Number(env.MAX_CONCURRENT_SCRAPES ?? 4),
  timeZone: 'America/Chicago',
  sessionMaxAgeSec: 400 * 24 * 3600, // browsers cap cookies at ~400 days
};

export const validateConfig = (): string[] => {
  const problems: string[] = [];
  const secrets = parseSecrets(config.sessionSecret);
  if (secrets.length === 0) {
    problems.push('SESSION_SECRET must be set (32+ characters)');
  } else if (secrets.some((s) => s.length < 32)) {
    problems.push('Each secret in SESSION_SECRET must be at least 32 characters');
  }
  return problems;
};
