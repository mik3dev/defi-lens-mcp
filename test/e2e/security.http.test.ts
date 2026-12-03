import { request } from 'node:http';
import { networkInterfaces } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { startHttp } from '../../src/transports/http.js';
import { testContext } from '../helpers/context.js';

const TOKEN = 'security-http-token-0123456789-0123456789';
const RPC_URL = 'http://127.0.0.1:9';
const ENV = { RPC_URL_ETHEREUM: RPC_URL, TRANSPORT: 'http', MCP_AUTH_TOKENS: TOKEN };

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
}

/** node:http, because fetch cannot set a forbidden header such as Host. */
function raw(
  port: number,
  opts: { method?: string; path?: string; headers?: Record<string, string>; host?: string },
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: opts.host ?? '127.0.0.1',
        port,
        method: opts.method ?? 'GET',
        path: opts.path ?? '/healthz',
        headers: opts.headers,
        timeout: 5000,
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
      },
    );
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.end();
  });
}

describe('http security', () => {
  let http: Awaited<ReturnType<typeof startHttp>>;
  const config = loadConfig(ENV);

  beforeAll(async () => {
    http = await startHttp(testContext(config.rpcUrls, { ...config, port: 0 }));
  });

  afterAll(async () => {
    await http?.close();
  });

  it('rejects a request whose Host header is not allowed', async () => {
    const rebound = await raw(http.port, { path: '/mcp', headers: { host: 'evil.example' } });
    expect(rebound.status).toBe(403);
    expect((await raw(http.port, { headers: { host: 'evil.example' } })).status).toBe(200);
    const authed = await raw(http.port, {
      method: 'POST',
      path: '/mcp',
      headers: { host: 'evil.example', authorization: `Bearer ${TOKEN}` },
    });
    expect(authed.status).toBe(403);
    expect((await raw(http.port, { headers: { host: `localhost:${http.port}` } })).status).toBe(
      200,
    );
  });

  it('rejects a request whose Origin is not local', async () => {
    const res = await raw(http.port, {
      path: '/mcp',
      headers: { origin: 'https://evil.example' },
    });
    expect(res.status).toBe(403);
  });

  it('does not disclose the server stack', async () => {
    for (const path of ['/healthz', '/nope']) {
      const res = await raw(http.port, { path });
      expect(res.headers['x-powered-by'], path).toBeUndefined();
    }
  });

  it('sends no CORS headers by default', async () => {
    const origin = `http://localhost:${http.port}`;
    const replies = [
      await raw(http.port, { headers: { origin } }),
      await raw(http.port, {
        method: 'OPTIONS',
        path: '/mcp',
        headers: { origin, 'access-control-request-method': 'POST' },
      }),
    ];
    for (const res of replies) {
      const cors = Object.keys(res.headers).filter((h) => h.startsWith('access-control-'));
      expect(cors).toEqual([]);
    }
  });

  it('binds to 127.0.0.1 unless HOST is set', async (t) => {
    expect(config.host).toBe('127.0.0.1');
    expect(loadConfig({ ...ENV, HOST: '0.0.0.0' }).host).toBe('0.0.0.0');
    const external = Object.values(networkInterfaces())
      .flatMap((list) => list ?? [])
      .find((i) => i.family === 'IPv4' && !i.internal);
    if (!external) return t.skip('no non-loopback interface to probe on this machine');
    await expect(raw(http.port, { host: external.address })).rejects.toMatchObject({
      code: 'ECONNREFUSED',
    });
  });
});
