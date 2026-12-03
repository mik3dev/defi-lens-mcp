import { encodeErrorResult, parseAbi } from 'viem';
import { afterEach, describe, expect, it } from 'vitest';
import { getClient } from '../../src/chains.js';
import { requestScope } from '../../src/context.js';
import { TtlCache } from '../../src/lib/cache.js';
import { testContext } from '../helpers/context.js';
import { type Endpoint, startReplayServer, startRpcServer } from '../helpers/rpc-server.js';

const recording = [{ method: 'eth_blockNumber', params: [], result: '0x10' }];

let ep: Endpoint | undefined;
let gateway: Endpoint | undefined;
afterEach(async () => {
  await ep?.stop();
  await gateway?.stop();
  ep = undefined;
  gateway = undefined;
});

const LOOKUP_TARGET = '0x00000000000000000000000000000000000000AA';
const offchainLookupAbi = parseAbi([
  'error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData)',
]);

describe('createContext', () => {
  it('creates a client only for configured chains', () => {
    const ctx = testContext({ ethereum: 'http://a', polygon: 'http://b' });
    expect(Object.keys(ctx.clients).sort()).toEqual(['ethereum', 'polygon']);
    expect(ctx.clients.polygon?.transport.url).toBe('http://b');
    expect(ctx.clients.polygon?.chain?.id).toBe(137);
    expect(ctx.cache).toBeInstanceOf(TtlCache);
    expect(typeof ctx.fetch).toBe('function');
  });

  it('has no indexer clients without an Alchemy key', () => {
    expect(testContext({ ethereum: 'http://a' }).indexerClients).toEqual({});
  });

  it('creates Alchemy indexer clients for every chain when a key is set', () => {
    const ctx = testContext({ ethereum: 'http://a' }, { alchemyApiKey: 'k' });
    expect(Object.keys(ctx.indexerClients).sort()).toEqual([
      'arbitrum',
      'base',
      'ethereum',
      'polygon',
    ]);
    expect(ctx.indexerClients.base?.transport.url).toBe('https://base-mainnet.g.alchemy.com/v2/k');
  });

  it('points indexer clients at the given test URLs instead of Alchemy', () => {
    const ctx = testContext({}, { alchemyApiKey: 'k' }, { indexerUrls: { base: 'http://local' } });
    expect(Object.keys(ctx.indexerClients)).toEqual(['base']);
    expect(ctx.indexerClients.base?.transport.url).toBe('http://local');
    expect(ctx.indexerClients.base?.chain?.id).toBe(8453);
  });

  it('counts upstream HTTP requests inside a request scope', async () => {
    ep = await startReplayServer(recording);
    const ctx = testContext({ ethereum: ep.rpcUrl });
    const store = { upstreamRequests: 0 };
    const n = await requestScope.run(store, () =>
      getClient(ctx, 'ethereum').getBlockNumber({ cacheTime: 0 }),
    );
    expect(n).toBe(16n);
    expect(store.upstreamRequests).toBe(1);
  });

  it('does not fail outside a request scope', async () => {
    ep = await startReplayServer(recording);
    const ctx = testContext({ ethereum: ep.rpcUrl });
    await expect(getClient(ctx, 'ethereum').getBlockNumber({ cacheTime: 0 })).resolves.toBe(16n);
  });

  it('never follows an OffchainLookup revert to a contract-chosen URL (CCIP-Read off)', async () => {
    let gatewayHits = 0;
    gateway = await startRpcServer(() => {
      gatewayHits += 1;
      return { result: '0x' };
    });
    const revertData = encodeErrorResult({
      abi: offchainLookupAbi,
      errorName: 'OffchainLookup',
      args: [LOOKUP_TARGET, [gateway.rpcUrl], '0x', '0x12345678', '0x'],
    });
    ep = await startRpcServer(() => ({
      error: { code: 3, message: 'execution reverted', data: revertData },
    }));
    const ctx = testContext({ ethereum: ep.rpcUrl });
    await expect(
      getClient(ctx, 'ethereum').call({ to: LOOKUP_TARGET, data: '0x12345678' }),
    ).rejects.toThrow();
    expect(gatewayHits).toBe(0);
  });
});
