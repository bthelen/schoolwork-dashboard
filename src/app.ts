import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { RateLimiter } from './auth/ratelimit.js';
import {
  accountKey,
  decryptSession,
  encryptSession,
  needsRenewal,
  type AccountType,
} from './auth/session.js';
import { bucketize } from './domain/classify.js';
import type { Buckets } from './domain/types.js';
import type { RefresherPool, RefreshState } from './refresher.js';
import { FrontlineAuthError, type Credentials } from './scraper/frontline-http.js';

export interface AppDeps {
  refresher: RefresherPool;
  verifyLogin: (creds: Credentials) => Promise<void>;
  sessionSecrets: string | string[];
  sessionMaxAgeSec: number;
  devCreds?: Credentials | null;
  secureCookies: boolean;
  timeZone: string;
  loginRateLimiter?: RateLimiter;
  now?: () => number;
  webDir?: string;
}

const COOKIE = 'sd_session';

declare module 'fastify' {
  interface FastifyRequest {
    account?: { key: string; creds: Required<Credentials> };
  }
}

export interface DashboardChild {
  name: string;
  school: string;
  courses: { name: string; teacher: string; currentGrade: number | null }[];
  buckets: Buckets;
}

export const buildApp = (deps: AppDeps) => {
  const now = deps.now ?? Date.now;
  const loginLimiter = deps.loginRateLimiter ?? new RateLimiter({ windowMs: 15 * 60_000, max: 10, now });
  const app = Fastify({ logger: deps.secureCookies, trustProxy: deps.secureCookies });
  app.register(cookie);

  app.addHook('onSend', async (req, reply) => {
    reply.header('Content-Security-Policy', [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "connect-src 'self'",
      "img-src 'self' data:",
      "base-uri 'none'",
      "frame-ancestors 'none'",
      "form-action 'self'",
    ].join('; '));
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'same-origin');
    if (deps.secureCookies) reply.header('Strict-Transport-Security', 'max-age=31536000');
    if (req.url.startsWith('/api/') || req.url.startsWith('/auth/')) {
      reply.header('Cache-Control', 'no-store');
    }
  });

  const cookieOpts = {
    path: '/',
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: deps.secureCookies,
  };

  const setSession = (reply: FastifyReply, creds: Required<Credentials>) => {
    const token = encryptSession(
      { user: creds.user, pass: creds.pass, accountType: creds.accountType, iat: Math.floor(now() / 1000) },
      deps.sessionSecrets,
    );
    reply.setCookie(COOKIE, token, { ...cookieOpts, maxAge: deps.sessionMaxAgeSec });
  };

  const clearSession = (reply: FastifyReply) => {
    reply.clearCookie(COOKIE, cookieOpts);
  };

  const todayFor = (tz?: string) => {
    let timeZone = deps.timeZone;
    if (tz) {
      try {
        new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date(now()));
        timeZone = tz;
      } catch {
        // invalid IANA zone: keep server default
      }
    }
    return new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date(now()));
  };

  const requireUser = async (req: FastifyRequest, reply: FastifyReply) => {
    const nowSec = Math.floor(now() / 1000);
    const verified = decryptSession(req.cookies[COOKIE], deps.sessionSecrets, deps.sessionMaxAgeSec, nowSec);
    if (!verified) return reply.code(401).send({ error: 'unauthorized' });
    const { user, pass, accountType } = verified.session;
    const creds: Required<Credentials> = { user, pass, accountType };
    req.account = { key: accountKey(user, accountType, deps.sessionSecrets), creds };
    if (needsRenewal(verified, nowSec)) setSession(reply, creds);
  };

  app.get('/healthz', async () => ({ ok: true }));

  app.get('/api/config', async () => ({ devLogin: !!deps.devCreds }));

  const finishLogin = async (reply: FastifyReply, creds: Required<Credentials>) => {
    try {
      await deps.verifyLogin(creds);
    } catch (e: unknown) {
      if (e instanceof FrontlineAuthError) return reply.code(401).send({ error: 'Invalid Frontline username or password.' });
      return reply.code(502).send({ error: 'Could not reach Frontline right now. Please try again shortly.' });
    }
    const key = accountKey(creds.user, creds.accountType, deps.sessionSecrets);
    setSession(reply, creds);
    await deps.refresher.onLogin(key, creds);
    return { ok: true };
  };

  app.post<{ Body: { user?: string; pass?: string; accountType?: string } }>('/auth/login', async (req, reply) => {
    if (!loginLimiter.allow(req.ip)) {
      return reply.code(429).send({ error: 'Too many sign-in attempts. Please wait a few minutes and try again.' });
    }
    const user = typeof req.body?.user === 'string' ? req.body.user.trim() : '';
    const pass = typeof req.body?.pass === 'string' ? req.body.pass : '';
    const rawType = req.body?.accountType;
    const accountType: AccountType = rawType === 'student' ? 'student' : 'parent';
    if (!user || !pass || user.length > 200 || pass.length > 200) {
      return reply.code(400).send({ error: 'Username and password are required.' });
    }
    return finishLogin(reply, { user, pass, accountType });
  });

  if (deps.devCreds) {
    const dev: Required<Credentials> = {
      user: deps.devCreds.user.trim(),
      pass: deps.devCreds.pass,
      accountType: deps.devCreds.accountType ?? 'parent',
    };
    app.post('/auth/dev', async (_req, reply) => finishLogin(reply, dev));
  }

  app.post('/auth/logout', async (req, reply) => {
    const nowSec = Math.floor(now() / 1000);
    const verified = decryptSession(req.cookies[COOKIE], deps.sessionSecrets, deps.sessionMaxAgeSec, nowSec);
    if (verified) {
      const key = accountKey(verified.session.user, verified.session.accountType, deps.sessionSecrets);
      await deps.refresher.forget(key);
    }
    clearSession(reply);
    return { ok: true };
  });

  app.register(async (api) => {
    api.addHook('preHandler', requireUser);

    api.get('/api/me', async (req) => ({
      user: req.account!.creds.user,
      accountType: req.account!.creds.accountType,
    }));

    const respondDashboard = async (state: RefreshState, req: FastifyRequest, reply: FastifyReply, tz?: string) => {
      if (state.authError) {
        await deps.refresher.forget(req.account!.key);
        clearSession(reply);
        return reply.code(401).send({
          error: 'reauth_required',
          message: 'Your Frontline password changed or expired. Please sign in again.',
        });
      }
      const today = todayFor(tz);
      const children: DashboardChild[] = (state.snapshot?.children ?? []).map((c) => ({
        name: c.name,
        school: c.school,
        courses: c.courses.map(({ name, teacher, currentGrade }) => ({ name, teacher, currentGrade })),
        buckets: bucketize(c.courses, today),
      }));
      return {
        scrapedAt: state.snapshot?.scrapedAt ?? null,
        refreshing: state.refreshing,
        error: state.error,
        today,
        user: req.account!.creds.user,
        accountType: req.account!.creds.accountType,
        children,
      };
    };

    api.get<{ Querystring: { tz?: string } }>('/api/dashboard', async (req, reply) => {
      const state = await deps.refresher.get(req.account!.key, req.account!.creds);
      return respondDashboard(state, req, reply, req.query?.tz);
    });

    api.post<{ Querystring: { tz?: string } }>('/api/refresh', async (req, reply) => {
      const state = await deps.refresher.force(req.account!.key, req.account!.creds);
      if (!state.authError) reply.code(202);
      return respondDashboard(state, req, reply, req.query?.tz);
    });
  });

  const webDir = resolve(deps.webDir ?? 'web');
  if (existsSync(webDir)) app.register(fastifyStatic, { root: webDir });

  return app;
};
