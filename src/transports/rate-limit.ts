import type express from 'express';
import { type RateLimitInfo, rateLimit } from 'express-rate-limit';
import { digest, presentedToken } from './token.js';

const WINDOW_MS = 60_000;
const AUTH_FAILURES_PER_WINDOW = 20;
const UNAUTHORIZED = 401;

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

/**
 * Counts only requests that end in 401, per client IP (20 per minute). Once over, every request
 * from that IP is answered 429 before auth runs, which slows token guessing.
 */
export function authFailureLimit(): express.RequestHandler {
  return rateLimit({
    windowMs: WINDOW_MS,
    limit: AUTH_FAILURES_PER_WINDOW,
    legacyHeaders: false,
    standardHeaders: false,
    handler: rejectRateLimited,
    validate,
    skipSuccessfulRequests: true,
    requestWasSuccessful: (_req, res) => res.statusCode !== UNAUTHORIZED,
  });
}
