import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const ENTRY = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
const TOKEN = 'index-http-token-0123456789-0123456789';
const STARTUP_TIMEOUT_MS = 10_000;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function waitForHealthz(url: string, child: ChildProcess): Promise<Response> {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited with code ${child.exitCode}`);
    try {
      return await fetch(url);
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error('server did not start in time');
}

describe.skipIf(!existsSync(ENTRY))('index.ts http startup', () => {
  let child: ChildProcess | undefined;

  afterEach(() => {
    child?.kill();
    child = undefined;
  });

  it('starts the HTTP transport from the environment and serves /healthz and /mcp auth', async () => {
    const port = await freePort();
    child = spawn(process.execPath, [ENTRY], {
      env: {
        PATH: process.env.PATH,
        TRANSPORT: 'http',
        HOST: '127.0.0.1',
        PORT: String(port),
        MCP_AUTH_TOKENS: TOKEN,
        RPC_URL_ETHEREUM: 'http://127.0.0.1:1',
        LOG_LEVEL: 'error',
      },
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    const base = `http://127.0.0.1:${port}`;
    const health = await waitForHealthz(`${base}/healthz`, child);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: 'ok' });
    const denied = await fetch(`${base}/mcp`, { method: 'POST', body: '{}' });
    expect(denied.status).toBe(401);
  }, 30_000);
});
