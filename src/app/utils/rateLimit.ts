import crypto from 'crypto';
import { NextFunction, Request, Response } from 'express';
import httpStatus from 'http-status';
import AppError from '../errors/AppError';
import config from '../config';
import prisma from './prisma';
import { clientIp } from './clientIp';

/**
 * Fixed-window counters in PostgreSQL, shared by all instances and kept across restarts.
 * Every window expires by itself; nothing here can lock anyone out permanently.
 */

// Keys contain emails and IP addresses, so only an HMAC of them is stored.
const storageKey = (key: string) =>
  crypto.createHmac('sha256', config.jwt_access_token_secret ?? 'rate-limit').update(key).digest('hex');

/** Atomically counts one hit. */
export const hit = async (key: string, windowMs: number) => {
  const rows = await prisma.$queryRaw<{ count: number; retry: number }[]>`
    INSERT INTO "RateLimit" AS r ("key", "count", "resetAt")
    VALUES (${storageKey(key)}, 1, now() + ${windowMs}::int * interval '1 millisecond')
    ON CONFLICT ("key") DO UPDATE SET
      "count"   = CASE WHEN r."resetAt" <= now() THEN 1 ELSE r."count" + 1 END,
      "resetAt" = CASE WHEN r."resetAt" <= now() THEN EXCLUDED."resetAt" ELSE r."resetAt" END
    RETURNING "count", GREATEST(1, CEIL(EXTRACT(EPOCH FROM ("resetAt" - now()))))::int AS retry`;
  if (Math.random() < 0.01) {
    prisma.$executeRaw`DELETE FROM "RateLimit" WHERE "resetAt" <= now()`.catch(() => undefined);
  }
  return rows[0];
};

export const reset = async (...keys: string[]) => {
  await prisma.rateLimit.deleteMany({ where: { key: { in: keys.map(storageKey) } } });
};

type Rule = { key: string; max: number; windowMs: number };

/**
 * Counts one hit against each rule in order and throws 429 at the first rule that is exhausted.
 * Later rules are not charged for a request an earlier rule already refused.
 */
export const consume = async (res: Response, message: string, rules: Rule[]) => {
  for (const rule of rules) {
    const { count, retry } = await hit(rule.key, rule.windowMs);
    if (count > rule.max) {
      res.setHeader('Retry-After', String(retry));
      throw new AppError(httpStatus.TOO_MANY_REQUESTS, message);
    }
  }
};

const MINUTE = 60_000;

/**
 * Middleware for a public submission endpoint: `perIp` requests per visitor when the visitor's address is
 * known, otherwise one shared `shared` ceiling for the whole endpoint.
 */
export const limitSubmissions =
  (name: string, limits: { perIp: number; shared: number; windowMs: number }) =>
  async (req: Request, res: Response, next: NextFunction) => {
    const ip = clientIp(req);
    try {
      await consume(res, 'Too many requests. Try again later.', [
        ip
          ? { key: `${name}:ip:${ip}`, max: limits.perIp, windowMs: limits.windowMs }
          : { key: `${name}:shared`, max: limits.shared, windowMs: limits.windowMs },
      ]);
      next();
    } catch (e) {
      next(e);
    }
  };

export const LIMITS = {
  inquiry: { perIp: 10, shared: 300, windowMs: 10 * MINUTE },
  jobApplication: { perIp: 10, shared: 100, windowMs: 60 * MINUTE },
  register: { perIp: 10, shared: 100, windowMs: 60 * MINUTE },
};

const LOGIN_WINDOW = 15 * MINUTE;
const LOGIN_MESSAGE = 'Too many failed login attempts. Please try again later.';

/**
 * Charges a login attempt *before* the password is checked, so parallel guesses cannot race past the limit.
 * Call the returned function after a successful login to give the attempt back.
 */
export const beginLogin = async (req: Request, res: Response, email: string) => {
  const ip = clientIp(req);
  const account = `login:email:${email.trim().toLowerCase()}`;
  const rules: Rule[] = ip
    ? [
        // Checked first: one address is stopped here before it can use up the account-wide allowance.
        { key: `${account}:ip:${ip}`, max: 5, windowMs: LOGIN_WINDOW },
        { key: `login:ip:${ip}`, max: 30, windowMs: LOGIN_WINDOW },
        { key: account, max: 30, windowMs: LOGIN_WINDOW },
      ]
    : [{ key: account, max: 10, windowMs: LOGIN_WINDOW }];
  await consume(res, LOGIN_MESSAGE, rules);
  return async () => {
    await reset(...rules.map((r) => r.key));
  };
};
