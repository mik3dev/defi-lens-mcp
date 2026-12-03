import { Writable } from 'node:stream';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { encodeAbiParameters, encodeFunctionResult, erc20Abi, multicall3Abi } from 'viem';
import { afterEach, describe, expect, it } from 'vitest';
import { getClient } from '../../src/chains.js';
import { type AppContext, requestScope } from '../../src/context.js';
import { createLogger } from '../../src/lib/logger.js';
import { ok, runTool } from '../../src/tools/shared.js';
import { testContext } from '../helpers/context.js';
import { type Endpoint, startRpcServer } from '../helpers/rpc-server.js';

const KEY = 'sup3r-secret-rpc-key-0123456789';
const BLOCK = { number: 5n, timestamp: 1700000000n };
const TOKEN = '0x00000000000000000000000000000000000000AA';
const SYMBOL_CALL = {
  address: TOKEN,
  abi: erc20Abi,
  functionName: 'symbol',
} as const;

const endpoints: Endpoint[] = [];
afterEach(async () => {
  await Promise.all(endpoints.splice(0).map((e) => e.stop()));
});

async function serve(...args: Parameters<typeof startRpcServer>): Promise<Endpoint> {
  const ep = await startRpcServer(...args);
  endpoints.push(ep);
  return ep;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function multicallReply(symbol: string) {
  const returnData = encodeAbiParameters([{ type: 'string' }], [symbol]);
  return {
    result: encodeFunctionResult({
      abi: multicall3Abi,
      functionName: 'aggregate3',
      result: [{ success: true, returnData }],
    }),
  };
}

describe('upstream concurrency limit', () => {
  it('never exceeds maxUpstreamConcurrency across chains and fetch', async () => {
    let active = 0;
    let observedMax = 0;
    const handler = async () => {
      active += 1;
      observedMax = Math.max(observedMax, active);
      await sleep(15);
      active -= 1;
      return { result: '0x10' };
    };
    const a = await serve(handler);
    const b = await serve(handler);
    const ctx = testContext(
      { ethereum: a.rpcUrl, base: b.rpcUrl },
      { maxUpstreamConcurrency: 3 },
      { indexerUrls: { polygon: b.rpcUrl } },
    );
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_blockNumber',
      params: [],
    });
    const viaFetch = () =>
      ctx.fetch(a.rpcUrl, {
        method: 'POST',
        body,
        headers: { 'content-type': 'application/json' },
      });
    const eth = getClient(ctx, 'ethereum');
    const base = getClient(ctx, 'base');
    const requests = Array.from({ length: 20 }, (_, i) => {
      if (i % 3 === 0) return viaFetch();
      return (i % 3 === 1 ? eth : base).request({ method: 'eth_blockNumber' });
    });
    await Promise.all(requests);
    expect(observedMax).toBe(3);
  });

  it('does not issue a request once the tool call was aborted', async () => {
    let hits = 0;
    const ep = await serve(() => {
      hits += 1;
      return { result: '0x10' };
    });
    const ctx = testContext({ ethereum: ep.rpcUrl }, { maxUpstreamConcurrency: 1 });
    const client = getClient(ctx, 'ethereum');
    const controller = new AbortController();
    const outcome = await runToolScope(controller, async () => {
      controller.abort(new Error('stop'));
      return client.request({ method: 'eth_blockNumber' }).then(
        () => 'sent',
        () => 'blocked',
      );
    });
    expect(outcome).toBe('blocked');
    expect(hits).toBe(0);
  });
});

function runToolScope<T>(controller: AbortController, fn: () => Promise<T>): Promise<T> {
  return requestScope.run({ upstreamRequests: 0, signal: controller.signal }, fn);
}

interface LogRecord {
  [field: string]: string;
}

function capture(rpcUrls: Parameters<typeof testContext>[0], toolTimeoutMs?: number) {
  const lines: LogRecord[] = [];
  const out = new Writable({
    write(chunk: Buffer, _enc, done) {
      lines.push(JSON.parse(chunk.toString()) as LogRecord);
      done();
    },
  });
  const secrets = [KEY, ...Object.values(rpcUrls)];
  const base = testContext(rpcUrls, {
    secrets,
    ...(toolTimeoutMs && { toolTimeoutMs }),
  });
  return {
    ctx: { ...base, logger: createLogger('debug', secrets, out) },
    lines,
  };
}

function payloadOf(result: CallToolResult): { code: string; retryable: boolean } {
  const first = result.content[0];
  if (first?.type !== 'text') throw new Error('expected a text result');
  return JSON.parse(first.text) as { code: string; retryable: boolean };
}

/** Stub tool: three multicalls (ethereum, base, ethereum); no data may leak when one fails. */
function stubTool(ctx: AppContext) {
  return runTool(ctx, 'stub_tool', 'ethereum', async (signal) => {
    const eth = getClient(ctx, 'ethereum');
    const base = getClient(ctx, 'base');
    const first = await eth.multicall({
      contracts: [SYMBOL_CALL],
      allowFailure: false,
    });
    signal.throwIfAborted();
    const second = await base.multicall({
      contracts: [SYMBOL_CALL],
      allowFailure: false,
    });
    signal.throwIfAborted();
    const third = await eth.multicall({
      contracts: [SYMBOL_CALL],
      allowFailure: false,
    });
    return ok('ethereum', BLOCK, { first, second, third });
  });
}

describe('failing as a whole', () => {
  it('fails as a whole on an upstream 429 mid-call', async () => {
    const good = await serve(() => multicallReply('FIRSTDATA'));
    let rateLimited = 0;
    const bad = await serve(
      () => {
        rateLimited += 1;
        return { error: { code: -32005, message: 'rate limited' } };
      },
      { status: 429 },
    );
    const goodUrl = `${good.rpcUrl}/${KEY}`;
    const badUrl = `${bad.rpcUrl}/${KEY}`;
    const { ctx, lines } = capture({ ethereum: goodUrl, base: badUrl });
    const result = await stubTool(ctx);
    const text = JSON.stringify(result);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    const payload = payloadOf(result);
    expect(payload).toMatchObject({ code: 'UPSTREAM_ERROR', retryable: true });
    expect(rateLimited).toBe(3); // first attempt plus two retries
    expect(text).not.toContain('FIRSTDATA');
    for (const secret of [goodUrl, badUrl, KEY, good.rpcUrl, bad.rpcUrl]) {
      expect(text).not.toContain(secret);
      expect(JSON.stringify(lines)).not.toContain(secret);
    }
  });

  it('fails as a whole on an upstream timeout mid-call', async () => {
    const good = await serve(() => multicallReply('FIRSTDATA'));
    const hang = await serve(() => new Promise<never>(() => undefined));
    const goodUrl = `${good.rpcUrl}/${KEY}`;
    const hangUrl = `${hang.rpcUrl}/${KEY}`;
    const { ctx, lines } = capture({ ethereum: goodUrl, base: hangUrl }, 1_000);
    const result = await stubTool(ctx);
    const text = JSON.stringify(result);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    const payload = payloadOf(result);
    expect(payload).toMatchObject({
      code: 'UPSTREAM_TIMEOUT',
      retryable: true,
    });
    expect(text).not.toContain('FIRSTDATA');
    for (const secret of [goodUrl, hangUrl, KEY]) {
      expect(text).not.toContain(secret);
      expect(JSON.stringify(lines)).not.toContain(secret);
    }
  });
});
