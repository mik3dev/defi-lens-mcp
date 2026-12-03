import { request } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../../../src/config.js';
import { startHttp } from '../../../src/transports/http.js';
import { testContext } from '../../helpers/context.js';

const TOKEN = 'http-app-token-0123456789-0123456789';
const BASE: Partial<Config> = {
  transport: 'http',
  host: '127.0.0.1',
  port: 0,
  authTokens: [TOKEN],
  secrets: [TOKEN],
};

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function raw(
  port: number,
  opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string },
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method: opts.method ?? 'POST',
        path: opts.path ?? '/mcp',
        headers: opts.headers,
      },
      (res) => {
        let body = '';
        res.on('data', (chunk: Buffer) => {
          body += chunk.toString();
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end(opts.body);
  });
}

describe('http app', () => {
  let http: Awaited<ReturnType<typeof startHttp>> | undefined;

  const start = async (overrides: Partial<Config> = {}) => {
    http = await startHttp(testContext({}, { ...BASE, ...overrides }));
    return http.port;
  };

  afterEach(async () => {
    await http?.close();
    http = undefined;
    vi.restoreAllMocks();
  });

  const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };

  it('rejects a JSON-RPC batch so every call counts against the rate limit', async () => {
    const port = await start();
    const batch = [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ];
    const reply = await raw(port, {
      headers: { ...auth, accept: 'application/json, text/event-stream' },
      body: JSON.stringify(batch),
    });
    expect(reply.status).toBe(400);
    expect(JSON.parse(reply.body)).toEqual({
      jsonrpc: '2.0',
      error: { code: -32600, message: 'Batch requests are not supported' },
      id: null,
    });
  });

  it.each([
    'text/plain',
    'application/foo+json',
    'application/json-seq',
    'application/x-www-form-urlencoded',
  ])('rejects a batch sent as %s before it can reach the handler', async (type) => {
    const port = await start();
    const batch = JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]);
    const reply = await raw(port, {
      headers: { ...auth, 'content-type': type, accept: 'application/json, text/event-stream' },
      body: batch,
    });
    expect(reply.status).toBe(415);
    expect(reply.body).not.toContain('"result"');
  });

  it('rejects a POST with no Content-Type', async () => {
    const port = await start();
    const { 'content-type': _omit, ...noType } = auth;
    const reply = await raw(port, { headers: noType, body: '[]' });
    expect(reply.status).toBe(415);
  });

  it('still rejects a batch when the charset is given', async () => {
    const port = await start();
    const reply = await raw(port, {
      headers: { ...auth, 'content-type': 'application/json; charset=utf-8' },
      body: '[{"jsonrpc":"2.0","id":1,"method":"tools/list"}]',
    });
    expect(reply.status).toBe(400);
  });

  it.each(['"x"', '1', 'null', 'true'])('rejects the non-object JSON body %s', async (body) => {
    const port = await start();
    const reply = await raw(port, { headers: auth, body });
    expect(reply.status).toBe(400);
  });

  describe('auth failure limit keying', () => {
    const attempt = (port: number, ip: string) =>
      raw(port, {
        headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
        body: '{}',
      });

    it('keys on the forwarded client IP when TRUST_PROXY is set', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const port = await start({ trustProxy: 1 });
      for (let i = 0; i < 20; i += 1) expect((await attempt(port, '203.0.113.1')).status).toBe(401);
      expect((await attempt(port, '203.0.113.1')).status).toBe(429);
      expect((await attempt(port, '203.0.113.2')).status).toBe(401);
      expect(errors).not.toHaveBeenCalled();
    });

    it('ignores X-Forwarded-For by default, without console warnings', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const port = await start();
      for (let i = 0; i < 20; i += 1) expect((await attempt(port, '203.0.113.1')).status).toBe(401);
      expect((await attempt(port, '203.0.113.2')).status).toBe(429);
      expect(errors).not.toHaveBeenCalled();
    });
  });

  it('counts every wrong bearer token in the app wiring and then answers 429 with Retry-After', async () => {
    const port = await start();
    const wrong = { authorization: 'Bearer wrong-token', 'content-type': 'application/json' };
    for (let i = 0; i < 20; i += 1) {
      expect((await raw(port, { headers: wrong, body: '{}' })).status).toBe(401);
    }
    const limited = await raw(port, { headers: wrong, body: '{}' });
    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBeDefined();
  });

  it('enforces RATE_LIMIT_RPM per token on /mcp but not on /healthz', async () => {
    const port = await start({ rateLimitRpm: 2 });
    const get = () => raw(port, { method: 'GET', headers: auth });
    expect((await get()).status).toBe(405);
    expect((await get()).status).toBe(405);
    const limited = await get();
    expect(limited.status).toBe(429);
    expect(JSON.parse(limited.body)).toEqual({ error: 'rate_limited' });
    expect((await raw(port, { method: 'GET', path: '/healthz' })).status).toBe(200);
  });

  it('does not send X-Powered-By', async () => {
    const port = await start();
    const res = await raw(port, { method: 'GET', path: '/healthz' });
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('answers 400 with a JSON-RPC body for malformed JSON', async () => {
    const port = await start();
    const res = await raw(port, { headers: auth, body: '{not json' });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({
      jsonrpc: '2.0',
      error: { code: -32700, message: 'Invalid JSON' },
      id: null,
    });
  });

  it('answers 415 for an unsupported content encoding', async () => {
    const port = await start();
    const res = await raw(port, { headers: { ...auth, 'content-encoding': 'bogus' }, body: '{}' });
    expect(res.status).toBe(415);
  });

  it('authenticates before parsing the body', async () => {
    const port = await start();
    const res = await raw(port, {
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    expect(res.status).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: 'unauthorized' });
  });

  it('rejects a Host header outside the localhost list with 403', async () => {
    const port = await start();
    const res = await raw(port, {
      method: 'GET',
      path: '/mcp',
      headers: { host: 'evil.test' },
    });
    expect(res.status).toBe(403);
  });

  it('rejects a foreign Origin on a local bind with 403', async () => {
    const port = await start();
    const res = await raw(port, {
      method: 'GET',
      path: '/mcp',
      headers: { origin: 'https://evil.test' },
    });
    expect(res.status).toBe(403);
  });

  it('takes the Host and Origin allow-list from ALLOWED_HOSTS for a non-local HOST', async () => {
    const port = await start({ host: '0.0.0.0', allowedHosts: ['mcp.example.com'] });
    const ok = await raw(port, {
      method: 'GET',
      path: '/mcp',
      headers: { host: 'mcp.example.com', origin: 'https://mcp.example.com' },
    });
    expect(ok.status).toBe(401);
    const badHost = await raw(port, {
      method: 'GET',
      path: '/mcp',
      headers: { host: 'evil.test' },
    });
    expect(badHost.status).toBe(403);
    const badOrigin = await raw(port, {
      method: 'GET',
      path: '/mcp',
      headers: { host: 'mcp.example.com', origin: 'https://evil.test' },
    });
    expect(badOrigin.status).toBe(403);
  });

  it('uses ALLOWED_HOSTS as the allow-list even when HOST is local', async () => {
    const port = await start({ host: '127.0.0.1', allowedHosts: ['mcp.example.com'] });
    const ok = await raw(port, {
      method: 'GET',
      path: '/mcp',
      headers: { host: 'mcp.example.com', origin: 'https://mcp.example.com' },
    });
    expect(ok.status).toBe(401);
    const badHost = await raw(port, {
      method: 'GET',
      path: '/mcp',
      headers: { host: 'evil.test' },
    });
    expect(badHost.status).toBe(403);
    const localhost = await raw(port, {
      method: 'GET',
      path: '/mcp',
      headers: { host: 'localhost' },
    });
    expect(localhost.status).toBe(403);
  });

  it('serves /healthz to a foreign Host when ALLOWED_HOSTS is set, while /mcp stays 403', async () => {
    const port = await start({ host: '0.0.0.0', allowedHosts: ['mcp.example.com'] });
    const health = await raw(port, {
      method: 'GET',
      path: '/healthz',
      headers: { host: '127.0.0.1:3000', origin: 'https://evil.test' },
    });
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toEqual({ status: 'ok' });
    const mcp = await raw(port, { headers: { host: '127.0.0.1:3000' } });
    expect(mcp.status).toBe(403);
  });

  it('keeps the localhost defaults when HOST is local and ALLOWED_HOSTS is unset', async () => {
    const port = await start({ host: '127.0.0.1', allowedHosts: [] });
    const ok = await raw(port, {
      method: 'GET',
      path: '/mcp',
      headers: { host: 'localhost' },
    });
    expect(ok.status).toBe(401);
  });

  it('logs through the app logger, not console, when binding non-local without ALLOWED_HOSTS', async () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const ctx = testContext({}, { ...BASE, host: '0.0.0.0' });
    const appWarn = vi.spyOn(ctx.logger, 'warn');
    http = await startHttp(ctx);
    expect(appWarn).toHaveBeenCalledTimes(1);
    expect(consoleWarn).not.toHaveBeenCalled();
  });
});
