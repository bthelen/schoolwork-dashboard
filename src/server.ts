import { buildApp } from './app.js';
import { RateLimiter } from './auth/ratelimit.js';
import { config, validateConfig } from './config.js';
import { RefresherPool } from './refresher.js';
import {
  FrontlineAuthError,
  scrapeFrontlineHttp,
  verifyFrontlineLogin,
  type Credentials,
} from './scraper/frontline-http.js';
import { FileStore, GcsStore } from './store/snapshot.js';

const problems = validateConfig();
if (problems.length) {
  console.error('Configuration problems:\n- ' + problems.join('\n- '));
  process.exit(1);
}

const store = config.snapshotBucket
  ? new GcsStore(config.snapshotBucket, config.sessionSecret)
  : new FileStore(config.snapshotDir, config.sessionSecret);

const timedScrape = async (creds: Credentials) => {
  const t0 = performance.now();
  try {
    const snapshot = await scrapeFrontlineHttp(creds);
    console.log(`scrape ok seconds=${((performance.now() - t0) / 1000).toFixed(1)}`);
    return snapshot;
  } catch (e) {
    const label = e instanceof FrontlineAuthError ? 'auth_failed' : 'failed';
    console.error(`scrape ${label} seconds=${((performance.now() - t0) / 1000).toFixed(1)}`);
    throw e;
  }
};

const refresher = new RefresherPool(store, timedScrape, {
  staleMs: config.staleMs,
  minGapMs: config.minRefreshGapMs,
  maxConcurrentScrapes: config.maxConcurrentScrapes,
});

const app = buildApp({
  refresher,
  verifyLogin: verifyFrontlineLogin,
  sessionSecrets: config.sessionSecret,
  sessionMaxAgeSec: config.sessionMaxAgeSec,
  devCreds: config.devCreds,
  secureCookies: config.isProd,
  timeZone: config.timeZone,
  loginRateLimiter: new RateLimiter({ windowMs: 15 * 60_000, max: 10 }),
});

await app.listen({ port: config.port, host: '0.0.0.0' });
