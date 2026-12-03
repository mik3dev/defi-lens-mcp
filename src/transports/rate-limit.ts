import type express from 'express';
import { ipKeyGenerator, type RateLimitInfo, rateLimit } from 'express-rate-limit';
import { digest, presentedToken } from './token.js';

const WINDOW_MS = 60_000;
const AUTH_FAILURES_PER_WINDOW = 20;

// express-rate-limit's own validation prints to the console, which stdout/stderr consumers may
// parse. Its two proxy checks are disabled because TRUST_PROXY is validated at startup and
// documented in SECURITY.md.
const validate = { trustProxy: false, xForwardedForHeader: false } as const;

const rateLimited = { error: 'rate_limited' };

/** 429 with a Retry-After (whole seconds, 1-60) taken from the limiter's reset time. */
const rejectRateLimited: express.RequestHandler = (req, res) => {
  const { rateLimit: info } = req as express.Request & { rateLimit?: RateLimitInfo };
  const resetAt = info?.resetTime?.getTime() ?? Date.now() + WINDOW_MS;
  const seconds = Math.min(WINDOW_MS / 1000, Math.max(1, Math.ceil((resetAt - Date.now()) / 1000)));
  res.status(429).set('Retry-After', String(seconds)).json(rateLimited);
};

/**
 * Fixed 60-second window of `rpm` requests per token. Keyed by the SHA-256 of the token, so the
 * token itself is never a store key. Place it after bearerAuth: only authenticated requests reach it.
 */
export function tokenRateLimit(rpm: number): express.RequestHandler {
  return rateLimit({
    windowMs: WINDOW_MS,
    limit: rpm,
    legacyHeaders: false,
    standardHeaders: false,
    handler: rejectRateLimited,
    validate,
    keyGenerator: (req) => digest(presentedToken(req.headers.authorization) ?? '').toString('hex'),
  });
}

interface FailureWindow {
  count: number;
  resetAt: number;
}

const MAX_TRACKED_IPS = 10_000;
const IPV6_SUBNET = 56;

export interface AuthFailureLimitOptions {
  /** Hard cap on tracked clients; the oldest entry is evicted beyond it. */
  maxEntries?: number;
  /** Called whenever expired entries are swept (tests). */
  onSweep?: () => void;
}

export interface AuthFailureLimiter {
  /** Answers 429 (before auth) once the client is over budget; never counts anything itself. */
  guard: express.RequestHandler;
  /** Counts one failed authentication for the request's client. Call it synchronously at rejection. */
  recordFailure: (req: express.Request) => void;
}

/**
 * Limits failed authentications per client (20 per minute, fixed window; IPv6 keyed by /56 like
 * express-rate-limit). `guard` only checks the count; `recordFailure` is called by bearerAuth at the
 * moment it rejects with 401, so the very next request's check already sees it and a concurrent
 * burst cannot overshoot. Authenticated requests never count, in flight or not. Once over, every
 * request from that client is answered 429 before auth runs (even with a valid token), which slows
 * token guessing. Memory is bounded: expired entries are swept at most once per window, and when
 * the table is still full the oldest entry is evicted.
 */
export function authFailureLimit(options: AuthFailureLimitOptions = {}): AuthFailureLimiter {
  const { maxEntries = MAX_TRACKED_IPS, onSweep } = options;
  const windows = new Map<string, FailureWindow>();
  let lastSweep = 0;

  const keyOf = (req: express.Request): string =>
    req.ip === undefined ? 'unknown' : ipKeyGenerator(req.ip, IPV6_SUBNET);

  const makeRoom = (now: number): void => {
    if (windows.size < maxEntries) return;
    if (now - lastSweep >= WINDOW_MS) {
      lastSweep = now;
      onSweep?.();
      for (const [key, w] of windows) if (w.resetAt <= now) windows.delete(key);
    }
    for (const key of windows.keys()) {
      if (windows.size < maxEntries) break;
      windows.delete(key);
    }
  };

  const current = (key: string, now: number): FailureWindow | undefined => {
    const w = windows.get(key);
    if (w && w.resetAt <= now) {
      windows.delete(key);
      return undefined;
    }
    return w;
  };

  const guard: express.RequestHandler = (req, res, next) => {
    const now = Date.now();
    const existing = current(keyOf(req), now);
    if (existing && existing.count >= AUTH_FAILURES_PER_WINDOW) {
      const seconds = Math.min(
        WINDOW_MS / 1000,
        Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
      );
      res.status(429).set('Retry-After', String(seconds)).json(rateLimited);
      return;
    }
    next();
  };

  const recordFailure = (req: express.Request): void => {
    const key = keyOf(req);
    const at = Date.now();
    const w = current(key, at);
    if (w) {
      windows.set(key, { ...w, count: w.count + 1 });
      return;
    }
    makeRoom(at);
    windows.set(key, { count: 1, resetAt: at + WINDOW_MS });
  };

  return { guard, recordFailure };
}
