import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const ENTRY = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
const TOKEN = 'shutdown-token-0123456789-0123456789-ab';
const STARTUP_TIMEOUT_MS = 10_000;
const EXIT_TIMEOUT_MS = 3000;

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

async function waitForHealthz(url: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited with code ${child.exitCode}`);
    try {
      await fetch(url, { signal: AbortSignal.timeout(2000) });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error('server did not start in time');
}

function exitOf(child: ChildProcess): Promise<{ code: number | null; signal: string | null }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('process did not exit in time')),
      EXIT_TIMEOUT_MS,
    );
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

/** Sends initialize over stdin and resolves on the answer (JSON-RPC id 1) on stdout. */
function initialized(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('server did not answer initialize in time')),
      STARTUP_TIMEOUT_MS,
    );
    let out = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes('"id":1')) {
        clearTimeout(timer);
        resolve();
      }
    });
    const init = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'shutdown-test', version: '0' },
      },
    };
    child.stdin?.write(`${JSON.stringify(init)}\n`);
  });
}

const baseEnv = {
  PATH: process.env.PATH,
  RPC_URL_ETHEREUM: 'http://127.0.0.1:1',
  LOG_LEVEL: 'error',
};

describe.skipIf(!existsSync(ENTRY))('graceful shutdown', () => {
  let child: ChildProcess | undefined;

  afterEach(() => {
    child?.kill('SIGKILL');
    child = undefined;
  });

  it.each(['SIGTERM', 'SIGINT'] as const)('http transport exits 0 on %s', async (signal) => {
    const port = await freePort();
    child = spawn(process.execPath, [ENTRY], {
      env: {
        ...baseEnv,
        TRANSPORT: 'http',
        HOST: '127.0.0.1',
        PORT: String(port),
        MCP_AUTH_TOKENS: TOKEN,
      },
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    await waitForHealthz(`http://127.0.0.1:${port}/healthz`, child);
    const exited = exitOf(child);
    child.kill(signal);
    expect(await exited).toEqual({ code: 0, signal: null });
  });

  it('stdio transport exits 0 on SIGTERM while stdin stays open', async () => {
    child = spawn(process.execPath, [ENTRY], {
      env: { ...baseEnv, TRANSPORT: 'stdio' },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    // Signal handlers attach right after the transport connects, before stdin is read, so an
    // initialize answer proves they are in place. A fixed sleep raced slow CI starts.
    await initialized(child);
    const exited = exitOf(child);
    child.kill('SIGTERM');
    expect(await exited).toEqual({ code: 0, signal: null });
  });
});
