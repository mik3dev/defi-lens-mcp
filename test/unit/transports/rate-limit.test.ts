import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bearerAuth } from '../../../src/transports/http.js';
import {
  type AuthFailureLimiter,
  authFailureLimit,
  tokenRateLimit,
} from '../../../src/transports/rate-limit.js';

const RPM = 5;
const TOKEN_A = 'token-a-0123456789-0123456789-0123';
const TOKEN_B = 'token-b-0123456789-0123456789-0123';
const WINDOW_MS = 60_000;

function buildApp(): express.Express {
  const app = express();
  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok' });
  });
  const failures = authFailureLimit();
  app.use(
    '/mcp',
    failures.guard,
    bearerAuth([TOKEN_A, TOKEN_B], failures.recordFailure),
    tokenRateLimit(RPM),
  );
  app.post('/mcp', (_req, res) => {
    res.json({ ok: true });
  });
  return app;
}

describe('rate limiting', () => {
  let server: ReturnType<express.Express['listen']>;
  let base: string;

  const post = (token?: string) =>
    fetch(`${base}/mcp`, {
      method: 'POST',
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    server = buildApp().listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    vi.useRealTimers();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('allows requests up to the budget and rejects the next', async () => {
    for (let i = 0; i < RPM; i++) expect((await post(TOKEN_A)).status).toBe(200);
    const res = await post(TOKEN_A);
    expect(res.status).toBe(429);
    const retryAfter = Number(res.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(await res.json()).toEqual({ error: 'rate_limited' });
  });

  it('keeps budgets separate per token', async () => {
    for (let i = 0; i < RPM; i++) await post(TOKEN_A);
    expect((await post(TOKEN_A)).status).toBe(429);
    expect((await post(TOKEN_B)).status).toBe(200);
  });

  it('restores the budget after the window', async () => {
    for (let i = 0; i < RPM; i++) await post(TOKEN_A);
    expect((await post(TOKEN_A)).status).toBe(429);
    vi.advanceTimersByTime(WINDOW_MS);
    expect((await post(TOKEN_A)).status).toBe(200);
  });

  it('limits repeated authentication failures per IP', async () => {
    for (let i = 0; i < 20; i++) expect((await post('wrong')).status).toBe(401);
    expect((await post('wrong')).status).toBe(429);
    expect((await post(TOKEN_A)).status).toBe(429);
    vi.advanceTimersByTime(WINDOW_MS);
    expect((await post(TOKEN_A)).status).toBe(200);
  });

  it('does not count successful requests toward the auth-failure limit', async () => {
    const budget = 30;
    for (let round = 0; round < budget / RPM; round++) {
      for (let i = 0; i < RPM; i++) expect((await post(TOKEN_B)).status).toBe(200);
      vi.advanceTimersByTime(WINDOW_MS);
    }
    expect((await post('wrong')).status).toBe(401);
  });

  it('never rate limits /healthz by token', async () => {
    for (let i = 0; i < RPM * 3; i++) {
      expect((await fetch(`${base}/healthz`)).status).toBe(200);
    }
  });
});

describe('authFailureLimit under concurrency', () => {
  it('does not count in-flight authenticated requests', async () => {
    const app = express();
    const failures = authFailureLimit();
    app.use('/mcp', failures.guard, bearerAuth([TOKEN_A], failures.recordFailure));
    app.post('/mcp', (_req, res) => {
      setTimeout(() => res.json({ ok: true }), 100);
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    try {
      const results = await Promise.all(
        Array.from({ length: 30 }, () =>
          fetch(url, { method: 'POST', headers: { authorization: `Bearer ${TOKEN_A}` } }),
        ),
      );
      expect(results.map((r) => r.status)).toEqual(Array(30).fill(200));
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('authFailureLimit burst', () => {
  it('lets exactly 20 concurrent wrong-token requests through as 401, then 429', async () => {
    const app = express();
    // Slow response writes keep every request in flight until all 50 have passed the guard.
    app.use((_req, res, next) => {
      const end = res.end.bind(res) as (...args: unknown[]) => express.Response;
      res.end = ((...args: unknown[]) => {
        setTimeout(() => end(...args), 150);
        return res;
      }) as typeof res.end;
      next();
    });
    const failures = authFailureLimit();
    app.use('/mcp', failures.guard, bearerAuth([TOKEN_A], failures.recordFailure));
    app.post('/mcp', (_req, res) => {
      res.json({ ok: true });
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    try {
      const results = await Promise.all(
        Array.from({ length: 50 }, (_, i) =>
          fetch(url, { method: 'POST', headers: { authorization: `Bearer wrong-${i}` } }),
        ),
      );
      const statuses = results.map((r) => r.status);
      expect(statuses.filter((s) => s === 401)).toHaveLength(20);
      expect(statuses.filter((s) => s === 429)).toHaveLength(30);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('authFailureLimit bounds and keying', () => {
  const LIMIT = 20;

  function drive(limiter: AuthFailureLimiter, ip: string, status: number): number {
    let sent = 0;
    const res = {
      status(code: number) {
        sent = code;
        return res;
      },
      set: () => res,
      json: () => res,
    };
    const req = { ip } as express.Request;
    let passed = false;
    limiter.guard(req, res as unknown as express.Response, () => {
      passed = true;
    });
    if (passed) {
      sent = status;
      if (status === 401) limiter.recordFailure(req);
    }
    return sent;
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('shares one budget across IPv6 addresses in the same /56', () => {
    const mw = authFailureLimit();
    for (let i = 0; i < LIMIT; i++) expect(drive(mw, `2001:db8:abcd:12::${i + 1}`, 401)).toBe(401);
    expect(drive(mw, '2001:db8:abcd:34::1', 200)).toBe(429);
    expect(drive(mw, '2001:db8:abcd:ff00::1', 200)).toBe(200);
  });

  it('caps the table and evicts the oldest entry instead of growing', () => {
    const mw = authFailureLimit({ maxEntries: 3 });
    for (let i = 0; i < LIMIT; i++) drive(mw, '10.0.0.1', 401);
    expect(drive(mw, '10.0.0.1', 200)).toBe(429);
    for (const ip of ['10.0.0.2', '10.0.0.3', '10.0.0.4']) drive(mw, ip, 401);
    expect(drive(mw, '10.0.0.1', 200)).toBe(200); // evicted
  });

  it('sweeps expired entries at most once per window, not on every failure', () => {
    const onSweep = vi.fn();
    const mw = authFailureLimit({ maxEntries: 3, onSweep });
    for (let i = 0; i < 50; i++) drive(mw, `10.1.0.${i}`, 401);
    expect(onSweep).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(WINDOW_MS);
    for (let i = 0; i < 50; i++) drive(mw, `10.2.0.${i}`, 401);
    expect(onSweep).toHaveBeenCalledTimes(2);
  });
});
