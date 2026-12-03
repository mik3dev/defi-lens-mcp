import { PassThrough } from 'node:stream';
import { BaseError, createPublicClient, custom } from 'viem';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { CHAINS } from '../../../src/chains.js';
import { ConfigError, loadConfig } from '../../../src/config.js';
import { createLogger } from '../../../src/lib/logger.js';
import { PINNED } from '../../fixtures/blocks.js';
import { testContext } from '../../helpers/context.js';
import { connectInMemory } from '../../helpers/tool-server.js';

// Obviously fake, recognisable values: the tests search every output for them.
const RPC_KEY = 'RPCSECRET0123456789abcdef';
const ALCHEMY_KEY = 'ALCHEMYSECRET0123456789';
const AUTH_TOKEN = 'AUTHTOKENSECRET0123456789-0123456789';
const TENDERLY_KEY = 'TENDERLYSECRET0123456789';
const ETHERSCAN_KEY = 'ETHERSCANSECRET0123456789';
const RPC_URL = `https://rpc.example.invalid/v2/${RPC_KEY}`;
const SECRET_VALUES = [RPC_KEY, ALCHEMY_KEY, AUTH_TOKEN, TENDERLY_KEY, ETHERSCAN_KEY, RPC_URL];

const OWNER = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
const POOL = '0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640';
const WETH = CHAINS.ethereum.wrappedNative;
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';

interface Call {
  label: string;
  name: string;
  args: Record<string, unknown>;
}

/** One call per tool (more where a tool reaches a different upstream, e.g. the indexer). */
const CALLS: Call[] = [
  { label: 'aave', name: 'get_aave_positions', args: { chain: 'ethereum', address: OWNER } },
  {
    label: 'large movements (pool)',
    name: 'get_large_movements',
    args: { chain: 'ethereum', mode: 'pool', pool: POOL, minUsd: 1000 },
  },
  {
    label: 'large movements (wallet, indexer)',
    name: 'get_large_movements',
    args: { chain: 'ethereum', mode: 'wallet', address: OWNER, minUsd: 1000 },
  },
  { label: 'pool state', name: 'get_pool_state', args: { chain: 'ethereum', pool: POOL } },
  {
    label: 'swap quote',
    name: 'get_swap_quote',
    args: { chain: 'ethereum', tokenIn: WETH, tokenOut: USDC, amountIn: '1' },
  },
  {
    label: 'token balances (explicit)',
    name: 'get_token_balances',
    args: { chain: 'ethereum', address: OWNER, tokens: [WETH] },
  },
  {
    label: 'token balances (indexer)',
    name: 'get_token_balances',
    args: { chain: 'ethereum', address: OWNER },
  },
  {
    label: 'uniswap positions',
    name: 'get_uniswap_positions',
    args: { chain: 'ethereum', address: OWNER },
  },
  {
    label: 'simulate',
    name: 'simulate_transaction',
    args: { chain: 'ethereum', from: OWNER, to: POOL, blockNumber: String(PINNED.ethereum) },
  },
];

const config = loadConfig({
  RPC_URL_ETHEREUM: RPC_URL,
  ALCHEMY_API_KEY: ALCHEMY_KEY,
  MCP_AUTH_TOKENS: AUTH_TOKEN,
  SIMULATION_BACKEND: 'tenderly',
  TENDERLY_ACCOUNT: 'acct',
  TENDERLY_PROJECT: 'proj',
  TENDERLY_ACCESS_KEY: TENDERLY_KEY,
  ETHERSCAN_API_KEY: ETHERSCAN_KEY,
});

function leaked(text: string): string[] {
  return SECRET_VALUES.filter((s) => text.includes(s));
}

const ECHO = `upstream rejected ${RPC_URL} keys=${ETHERSCAN_KEY},${TENDERLY_KEY},${RPC_KEY},${ALCHEMY_KEY},${AUTH_TOKEN}`;

/**
 * Chain client whose every request fails with a viem error whose short message (the only part of an
 * upstream error that reaches a client) echoes the URL and every key. viem's own HTTP errors carry
 * fixed text, so this is what forces secrets into the client error path.
 */
function echoingClient() {
  return createPublicClient({
    transport: custom({
      async request() {
        throw new BaseError(ECHO);
      },
    }),
  });
}

/** Any request that still goes through fetch (e.g. Tenderly) throws an error echoing URL and headers. */
function stubFailingUpstream(): void {
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    throw new Error(`ECONNREFUSED ${url} headers=${JSON.stringify(init?.headers ?? {})} ${ECHO}`);
  });
}

async function runAllCalls(logLines: PassThrough) {
  const ctx = {
    ...testContext(config.rpcUrls, config),
    clients: { ethereum: echoingClient() },
    indexerClients: { ethereum: echoingClient() },
    logger: createLogger('debug', config.secrets, logLines),
  };
  const { client, close } = await connectInMemory(ctx);
  try {
    const results: string[] = [];
    for (const call of CALLS) {
      const result = await client.callTool({ name: call.name, arguments: call.args });
      expect(result.isError, call.label).toBe(true);
      results.push(JSON.stringify(result));
    }
    return results;
  } finally {
    await close();
  }
}

describe('secrets never leave the server', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('covers every tool', () => {
    expect([...new Set(CALLS.map((c) => c.name))].sort()).toHaveLength(7);
  });

  it('registers each secret value as a redaction target', () => {
    for (const secret of [RPC_KEY, ALCHEMY_KEY, AUTH_TOKEN, TENDERLY_KEY, ETHERSCAN_KEY, RPC_URL]) {
      expect(config.secrets, secret).toContain(secret);
    }
  });

  describe('when every upstream call fails', () => {
    let results: string[] = [];
    let logText = '';

    beforeAll(async () => {
      stubFailingUpstream();
      const out = new PassThrough();
      const chunks: string[] = [];
      out.on('data', (d) => chunks.push(String(d)));
      try {
        results = await runAllCalls(out);
      } finally {
        vi.unstubAllGlobals();
      }
      logText = chunks.join('');
    }, 60_000);

    it('no secret appears in any tool error', () => {
      expect(results).toHaveLength(CALLS.length);
      for (const [i, text] of results.entries()) {
        expect(leaked(text), CALLS[i]?.label).toEqual([]);
        // Upstream text did reach the client path: redaction, not absence, keeps it clean.
        expect(text, CALLS[i]?.label).toContain('[REDACTED]');
      }
    });

    it('no secret appears in any log line', () => {
      const lines = logText.trim().split('\n');
      expect(lines.length).toBeGreaterThanOrEqual(CALLS.length);
      expect(leaked(logText)).toEqual([]);
      // The failures did log the upstream text: redaction (not absence) is what keeps it clean.
      expect(logText).toContain('[REDACTED]');
    });
  });

  describe('config errors never echo values', () => {
    const BAD_VALUE = 'BADVALUESECRET0123';
    const cases: [string, Record<string, string>][] = [
      ['invalid Alchemy key', { ALCHEMY_API_KEY: `${BAD_VALUE}!!` }],
      [
        'short auth token',
        { RPC_URL_ETHEREUM: RPC_URL, TRANSPORT: 'http', MCP_AUTH_TOKENS: BAD_VALUE },
      ],
      ['bad log level', { RPC_URL_ETHEREUM: RPC_URL, LOG_LEVEL: BAD_VALUE }],
      ['bad numeric', { RPC_URL_ETHEREUM: RPC_URL, RATE_LIMIT_RPM: BAD_VALUE }],
      ['bad transport', { RPC_URL_ETHEREUM: RPC_URL, TRANSPORT: BAD_VALUE }],
      [
        'incomplete Tenderly',
        {
          RPC_URL_ETHEREUM: RPC_URL,
          SIMULATION_BACKEND: 'tenderly',
          TENDERLY_ACCESS_KEY: TENDERLY_KEY,
        },
      ],
      [
        'no chain, secrets set',
        { ETHERSCAN_API_KEY: ETHERSCAN_KEY, TENDERLY_ACCESS_KEY: BAD_VALUE },
      ],
    ];

    it.each(cases)('%s', (_label, env) => {
      let message = '';
      try {
        loadConfig(env);
      } catch (e) {
        expect(e).toBeInstanceOf(ConfigError);
        message = (e as Error).message;
      }
      expect(message).not.toBe('');
      expect(message).not.toContain(BAD_VALUE);
      expect(leaked(message)).toEqual([]);
    });
  });
});
