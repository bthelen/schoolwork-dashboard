import { describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { RateLimiter } from './auth/ratelimit.js';
import {
  accountKey,
  decryptSession,
  decryptSnapshot,
  encryptSession,
  encryptSnapshot,
  needsRenewal,
  type Session,
} from './auth/session.js';
import type { Child, Snapshot } from './domain/types.js';
import { RefresherPool } from './refresher.js';
import { FrontlineAuthError, type Credentials } from './scraper/frontline-http.js';
import { MemoryStore } from './store/snapshot.js';

const SECRET = 'a'.repeat(40);
const SECRET_NEW = 'b'.repeat(40);
const NOW = Date.parse('2026-10-24T18:00:00Z');

const child = (name: string): Child => ({
  id: name,
  name,
  school: 'Sample Middle School',
  courses: [{
    name: 'Math',
    section: '01',
    teacher: 'Teacher, A',
    currentGrade: 90,
    assignments: [{ title: `${name} hw`, category: 'F', assignDate: '2026-10-01', dueDate: '2026-10-20', gradeValue: '', maxValue: 100 }],
  }],
});

const snapshot = (children = [child('Alex'), child('Jordan')], scrapedAt = new Date(NOW).toISOString()): Snapshot => ({
  scrapedAt,
  children,
});

describe('session encryption & keys', () => {
  const s: Session = { user: 'parent1', pass: 's3cr3t!', accountType: 'parent', iat: 1000 };

  it('round-trips encrypted credentials with random IVs and hides plaintext', () => {
    const t1 = encryptSession(s, SECRET);
    const t2 = encryptSession(s, SECRET);
    expect(t1).not.toBe(t2);
    expect(t1).not.toContain('parent1');
    expect(t1).not.toContain('s3cr3t!');
    const verified = decryptSession(t1, SECRET, 500, 1200);
    expect(verified).toEqual({ session: s, rotated: false });
    expect(needsRenewal(verified!, 1200)).toBe(false);
    expect(needsRenewal(verified!, 1000 + 25 * 3600)).toBe(true);
  });

  it('supports zero-downtime secret rotation', () => {
    const oldToken = encryptSession(s, SECRET);
    const verified = decryptSession(oldToken, `${SECRET_NEW},${SECRET}`, 500, 1200);
    expect(verified).toEqual({ session: s, rotated: true });
    expect(needsRenewal(verified!, 1200)).toBe(true);
  });

  it('rejects tampering, wrong secret, expiry, future iat, and garbage', () => {
    const t = encryptSession(s, SECRET);
    const parts = t.split('.');
    const tampered = [parts[0], parts[1], parts[2], `${parts[3]!.slice(0, -1)}${parts[3]!.endsWith('A') ? 'B' : 'A'}`].join('.');
    expect(decryptSession(tampered, SECRET, 500, 1200)).toBeNull();
    expect(decryptSession(t, SECRET_NEW, 500, 1200)).toBeNull();
    expect(decryptSession(t, SECRET, 500, 2000)).toBeNull();
    expect(decryptSession(t, SECRET, 500, 900)).toBeNull();
    expect(decryptSession(`${t}.extra`, SECRET, 500, 1200)).toBeNull();
    expect(decryptSession('not-a-token', SECRET, 500, 1200)).toBeNull();
    expect(decryptSession(undefined, SECRET, 500, 1200)).toBeNull();
  });

  it('derives opaque, case-insensitive, account-type-scoped keys', () => {
    const k1 = accountKey('Parent1', 'parent', SECRET);
    const k2 = accountKey(' parent1 ', 'parent', SECRET);
    const k3 = accountKey('parent1', 'student', SECRET);
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
    expect(k1).toMatch(/^[a-f0-9]{64}$/);
    expect(k1).not.toContain('parent1');
  });

  it('encrypts and decrypts snapshots at rest', () => {
    const snap = snapshot();
    const blob = encryptSnapshot(snap, SECRET);
    expect(blob).not.toContain('Alex');
    expect(decryptSnapshot<Snapshot>(blob, SECRET)).toEqual(snap);
    expect(decryptSnapshot<Snapshot>(blob, `${SECRET_NEW},${SECRET}`)).toEqual(snap);
    expect(decryptSnapshot<Snapshot>(blob, SECRET_NEW)).toBeNull();
  });
});

describe('rateLimiter', () => {
  it('enforces sliding window limits per IP', () => {
    let t = NOW;
    const rl = new RateLimiter({ windowMs: 60_000, max: 2, now: () => t });
    expect(rl.allow('1.1.1.1')).toBe(true);
    expect(rl.allow('1.1.1.1')).toBe(true);
    expect(rl.allow('1.1.1.1')).toBe(false);
    expect(rl.allow('2.2.2.2')).toBe(true);
    t += 61_000;
    expect(rl.allow('1.1.1.1')).toBe(true);
  });
});

describe('RefresherPool', () => {
  const opts = { staleMs: 30 * 60_000, minGapMs: 60_000 };
  const credsA: Credentials = { user: 'alice', pass: 'pwA', accountType: 'parent' };
  const credsB: Credentials = { user: 'bob', pass: 'pwB', accountType: 'student' };

  it('scrapes once per account when no data, even with concurrent callers', async () => {
    let calls = 0;
    const pool = new RefresherPool(new MemoryStore(), async () => { calls++; return snapshot(); }, { ...opts, now: () => NOW });
    const [a, b] = await Promise.all([pool.get('key-alice', credsA), pool.get('key-alice', credsA)]);
    expect(a.refreshing && b.refreshing).toBe(true);
    await pool.idle();
    expect(calls).toBe(1);
    expect((await pool.get('key-alice', credsA)).snapshot).not.toBeNull();
  });

  it('isolates snapshots between accounts and forgets on sign-out', async () => {
    const store = new MemoryStore();
    const pool = new RefresherPool(
      store,
      async (c) => snapshot([child(c.user)]),
      { ...opts, now: () => NOW },
    );
    await pool.get('key-alice', credsA);
    await pool.get('key-bob', credsB);
    await pool.idle();
    expect((await pool.get('key-alice', credsA)).snapshot?.children.map((c) => c.name)).toEqual(['alice']);
    expect((await pool.get('key-bob', credsB)).snapshot?.children.map((c) => c.name)).toEqual(['bob']);

    await pool.forget('key-alice');
    expect(await store.load('key-alice')).toBeNull();
    expect(await store.load('key-bob')).not.toBeNull();
  });

  it('serves a fresh snapshot without scraping, and rescrapes a stale one', async () => {
    let calls = 0;
    const store = new MemoryStore({ 'key-alice': snapshot() });
    let t = NOW;
    const pool = new RefresherPool(
      store,
      async () => { calls++; return snapshot([child('Alex')], new Date(t).toISOString()); },
      { ...opts, now: () => t },
    );
    await pool.get('key-alice', credsA); await pool.idle();
    expect(calls).toBe(0);
    t += 31 * 60_000;
    await pool.get('key-alice', credsA); await pool.idle();
    expect(calls).toBe(1);
  });

  it('rate-limits forced refreshes and records errors', async () => {
    let calls = 0;
    let t = NOW;
    const pool = new RefresherPool(
      new MemoryStore({ 'key-alice': snapshot() }),
      async () => { calls++; throw new Error('boom'); },
      { ...opts, now: () => t },
    );
    await pool.force('key-alice', credsA); await pool.idle();
    await pool.force('key-alice', credsA); await pool.idle();
    expect(calls).toBe(1);
    expect((await pool.get('key-alice', credsA)).error).toBe('boom');
    t += 61_000;
    await pool.force('key-alice', credsA); await pool.idle();
    expect(calls).toBe(2);
  });

  it('deduplicates concurrent cold-start store loads', async () => {
    let loads = 0;
    const store = {
      async load() {
        loads++;
        await new Promise((res) => setTimeout(res, 10));
        return snapshot();
      },
      async save() {},
      async delete() {},
    };
    const pool = new RefresherPool(store, async () => snapshot(), { ...opts, now: () => NOW });
    const [a, b] = await Promise.all([pool.get('key-alice', credsA), pool.get('key-alice', credsA)]);
    expect(loads).toBe(1);
    expect(a.snapshot).not.toBeNull();
    expect(b.snapshot).not.toBeNull();
  });

  it('treats an unparseable scrapedAt timestamp as stale', async () => {
    let calls = 0;
    const store = new MemoryStore({ 'key-alice': snapshot([child('Alex')], 'not-a-date') });
    const pool = new RefresherPool(store, async () => { calls++; return snapshot(); }, { ...opts, now: () => NOW });
    await pool.get('key-alice', credsA); await pool.idle();
    expect(calls).toBe(1);
  });

  it('caps concurrent outbound scrapes globally', async () => {
    let inFlight = 0;
    let maxSeen = 0;
    const pool = new RefresherPool(
      new MemoryStore(),
      async (c) => {
        inFlight++;
        maxSeen = Math.max(maxSeen, inFlight);
        await new Promise((res) => setTimeout(res, 20));
        inFlight--;
        return snapshot([child(c.user)]);
      },
      { ...opts, maxConcurrentScrapes: 2, now: () => NOW },
    );
    await Promise.all([
      pool.get('k1', { user: 'u1', pass: 'p', accountType: 'parent' }),
      pool.get('k2', { user: 'u2', pass: 'p', accountType: 'parent' }),
      pool.get('k3', { user: 'u3', pass: 'p', accountType: 'parent' }),
      pool.get('k4', { user: 'u4', pass: 'p', accountType: 'parent' }),
    ]);
    await pool.idle();
    expect(maxSeen).toBeLessThanOrEqual(2);
  });
});

describe('api', () => {
  const makeApp = (overrides: {
    verifyLogin?: (creds: Credentials) => Promise<void>;
    scrape?: (creds: Credentials) => Promise<Snapshot>;
    store?: MemoryStore;
    loginRateLimiter?: RateLimiter;
  } = {}) => {
    const store = overrides.store ?? new MemoryStore();
    const scrape = overrides.scrape ?? (async (c: Credentials) => snapshot([child(`${c.user}-kid`)]));
    const verifyLogin = overrides.verifyLogin ?? (async (c: Credentials) => {
      if (c.pass !== 'goodpass') throw new FrontlineAuthError();
    });
    const refresher = new RefresherPool(store, scrape, { staleMs: 1e9, minGapMs: 0, now: () => NOW });
    const app = buildApp({
      refresher,
      verifyLogin,
      sessionSecrets: SECRET,
      sessionMaxAgeSec: 3600 * 24 * 400,
      secureCookies: false,
      timeZone: 'America/Chicago',
      loginRateLimiter: overrides.loginRateLimiter,
      now: () => NOW,
      webDir: '/nonexistent',
    });
    return { app, refresher, store };
  };

  const login = async (app: ReturnType<typeof buildApp>, user: string, pass: string, accountType: 'parent' | 'student' = 'parent') => {
    const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { user, pass, accountType } });
    return { res, cookie: res.cookies.find((c) => c.name === 'sd_session')?.value };
  };

  it('rejects unauthenticated requests and invalid Frontline logins', async () => {
    const { app } = makeApp();
    expect((await app.inject({ method: 'GET', url: '/api/dashboard' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/refresh' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/me' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/auth/login', payload: { user: '', pass: '' } })).statusCode).toBe(400);
    expect((await login(app, 'alice', 'wrongpass')).res.statusCode).toBe(401);
  });

  it('rate-limits repeated login attempts per IP', async () => {
    const { app } = makeApp({ loginRateLimiter: new RateLimiter({ windowMs: 60_000, max: 2, now: () => NOW }) });
    expect((await login(app, 'alice', 'bad1')).res.statusCode).toBe(401);
    expect((await login(app, 'alice', 'bad2')).res.statusCode).toBe(401);
    expect((await login(app, 'alice', 'goodpass')).res.statusCode).toBe(429);
  });

  it('sets an encrypted long-lived HttpOnly cookie and isolates each user', async () => {
    const { app, refresher } = makeApp();
    const a = await login(app, 'parentA', 'goodpass', 'parent');
    const b = await login(app, 'studentB', 'goodpass', 'student');
    expect(a.res.statusCode).toBe(200);
    expect(b.res.statusCode).toBe(200);

    const cookieMeta = a.res.cookies.find((c) => c.name === 'sd_session')!;
    expect(cookieMeta.httpOnly).toBe(true);
    expect(cookieMeta.maxAge).toBeGreaterThan(300 * 24 * 3600);
    expect(cookieMeta.value).not.toContain('goodpass');
    expect(cookieMeta.value).not.toContain('parentA');

    await refresher.idle();

    const dashA = await app.inject({ method: 'GET', url: '/api/dashboard', cookies: { sd_session: a.cookie! } });
    const dashB = await app.inject({ method: 'GET', url: '/api/dashboard', cookies: { sd_session: b.cookie! } });
    expect(dashA.headers['cache-control']).toBe('no-store');
    expect(dashA.headers['content-security-policy']).toContain("script-src 'self'");
    expect(dashA.headers['content-security-policy']).not.toContain('accounts.google.com');
    expect(dashA.json().children.map((c: { name: string }) => c.name)).toEqual(['parentA-kid']);
    expect(dashB.json().children.map((c: { name: string }) => c.name)).toEqual(['studentB-kid']);
    expect(dashB.json().accountType).toBe('student');
    expect(JSON.stringify(dashA.json())).not.toContain('studentB');
  });

  it('prompts re-auth and clears cookie if Frontline password changed', async () => {
    let failAuth = false;
    const { app, refresher } = makeApp({
      scrape: async (c) => {
        if (failAuth) throw new FrontlineAuthError();
        return snapshot([child(c.user)]);
      },
    });
    const { cookie } = await login(app, 'alice', 'goodpass');
    await refresher.idle();

    failAuth = true;
    await app.inject({ method: 'POST', url: '/api/refresh', cookies: { sd_session: cookie! } });
    await refresher.idle();

    const res = await app.inject({ method: 'GET', url: '/api/dashboard', cookies: { sd_session: cookie! } });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe('reauth_required');
    const cleared = res.cookies.find((c) => c.name === 'sd_session');
    expect(cleared?.value).toBe('');
  });

  it('clears cookie and deletes cached snapshot on logout', async () => {
    const store = new MemoryStore();
    const { app, refresher } = makeApp({ store });
    const { cookie } = await login(app, 'alice', 'goodpass');
    await refresher.idle();
    const key = accountKey('alice', 'parent', SECRET);
    expect(await store.load(key)).not.toBeNull();

    const res = await app.inject({ method: 'POST', url: '/auth/logout', cookies: { sd_session: cookie! } });
    expect(res.statusCode).toBe(200);
    expect(await store.load(key)).toBeNull();
  });

  it('honors valid client timezone and falls back on invalid timezone', async () => {
    const { app, refresher } = makeApp();
    const { cookie } = await login(app, 'alice', 'goodpass');
    await refresher.idle();
    const pacific = (await app.inject({
      method: 'GET',
      url: '/api/dashboard?tz=Pacific/Kiritimati',
      cookies: { sd_session: cookie! },
    })).json();
    expect(pacific.today).toBe('2026-10-25'); // 18:00 UTC + 14h -> next day

    const fallback = (await app.inject({
      method: 'GET',
      url: '/api/dashboard?tz=Not/AZone',
      cookies: { sd_session: cookie! },
    })).json();
    expect(fallback.today).toBe('2026-10-24');
  });
});
