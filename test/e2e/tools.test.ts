import { AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv';
import type { Address } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CHAINS } from '../../src/chains.js';
import { REPORTING_NOTE } from '../../src/tools/shared.js';
import { PINNED } from '../fixtures/blocks.js';
import {
  AAVE_WALLETS,
  DISCOVERY_WALLET,
  LARGE_MOVEMENTS_WALLET,
  UNISWAP_WALLETS,
} from '../fixtures/wallets.js';
import { chainEndpoint } from '../helpers/chain-endpoint.js';
import { connectStdio, type StdioSession } from '../helpers/mcp-client.js';

const USDC_WETH_005: Address = '0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640';
const DAI: Address = '0x6B175474E89094C44Da98b954EedeAC495271d0F';
// Never contacted: listing tools makes no RPC request.
const UNUSED_RPC_URL = 'http://127.0.0.1:9';
const SPAWN_TEST_TIMEOUT_MS = 20_000;

interface ToolCase {
  tool: string;
  /** Distinguishes several cases of one tool (e.g. its modes) in the test name. */
  label?: string;
  validArgs: Record<string, unknown>;
  /** Recording under test/fixtures/rpc/ that answers the call (ethereum). */
  fixture: string;
  /**
   * Expected error code instead of a success. The spawned server gets no ALCHEMY_API_KEY and no
   * indexer URL can be pointed at the local endpoint, so indexer-backed calls end in this error.
   */
  expectError?: string;
}

/**
 * One call per registered tool, one per mode where a tool has modes; each must succeed unless it sets
 * `expectError`. Extended whenever a tool is added.
 */
const CASES: ToolCase[] = [
  {
    tool: 'get_aave_positions',
    validArgs: { chain: 'ethereum', address: AAVE_WALLETS.borrower.ethereum },
    fixture: 'e2e-aave-positions',
  },
  {
    tool: 'get_large_movements',
    label: 'get_large_movements token',
    validArgs: {
      chain: 'ethereum',
      mode: 'token',
      token: DAI,
      minAmount: '5000',
      lookbackMinutes: 2,
    },
    fixture: 'e2e-large-movements-token',
  },
  {
    tool: 'get_large_movements',
    label: 'get_large_movements pool',
    validArgs: {
      chain: 'ethereum',
      mode: 'pool',
      pool: USDC_WETH_005,
      minUsd: 5000,
      lookbackMinutes: 2,
    },
    fixture: 'e2e-large-movements-pool',
  },
  {
    tool: 'get_large_movements',
    label: 'get_large_movements wallet',
    validArgs: { chain: 'ethereum', mode: 'wallet', address: LARGE_MOVEMENTS_WALLET, minUsd: 3000 },
    fixture: 'e2e-large-movements-wallet',
    expectError: 'INDEXER_NOT_CONFIGURED',
  },
  {
    tool: 'get_pool_state',
    validArgs: { chain: 'ethereum', pool: USDC_WETH_005 },
    fixture: 'e2e-pool-state',
  },
  {
    tool: 'get_swap_quote',
    validArgs: {
      chain: 'ethereum',
      tokenIn: CHAINS.ethereum.wrappedNative,
      tokenOut: DISCOVERY_WALLET.pricedTokens.USDC,
      amountIn: '1',
    },
    fixture: 'e2e-swap-quote',
  },
  {
    tool: 'get_token_balances',
    validArgs: {
      chain: 'ethereum',
      address: DISCOVERY_WALLET.owner,
      tokens: [CHAINS.ethereum.wrappedNative, DISCOVERY_WALLET.pricedTokens.USDC],
    },
    fixture: 'e2e-token-balances',
  },
  {
    tool: 'get_uniswap_positions',
    validArgs: { chain: 'ethereum', address: UNISWAP_WALLETS.owner.ethereum },
    fixture: 'e2e-uniswap-positions',
  },
  {
    tool: 'simulate_transaction',
    validArgs: {
      chain: 'ethereum',
      from: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045',
      to: '0x000000000000000000000000000000000000dEaD',
      value: '1000000000000000',
      blockNumber: String(PINNED.ethereum),
    },
    fixture: 'e2e-simulate-transaction',
  },
];

describe('every registered tool', { timeout: SPAWN_TEST_TIMEOUT_MS }, () => {
  let session: StdioSession;

  beforeAll(async () => {
    session = await connectStdio({ RPC_URL_ETHEREUM: UNUSED_RPC_URL });
  }, 30_000);

  afterAll(async () => {
    await session?.close();
  });

  it('has a call case for each listed tool', async () => {
    const { tools } = await session.client.listTools();
    const expected = [...new Set(CASES.map((c) => c.tool))].sort();
    expect(tools.map((t) => t.name).sort()).toEqual(expected);
  });

  it('advertises a description, object schemas and the read-only hint', async () => {
    const { tools } = await session.client.listTools();
    for (const tool of tools) {
      expect(tool.description?.length, tool.name).toBeGreaterThan(0);
      expect(tool.inputSchema.type, tool.name).toBe('object');
      expect(tool.outputSchema?.type, tool.name).toBe('object');
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
    }
  });

  // Check 6 (phase 8): an agent cited one block for all answers and dropped warnings.
  it('tells the agent how to report results, in the instructions and in every description', async () => {
    const instructions = session.client.getInstructions() ?? '';
    for (const phrase of [
      'blockNumber',
      'warnings',
      'riskFlags',
      'verbatim',
      'not a per-token price',
    ]) {
      expect(instructions, phrase).toContain(phrase);
    }
    const { tools } = await session.client.listTools();
    for (const tool of tools) {
      expect(tool.description, tool.name).toContain(REPORTING_NOTE);
    }
  });
});

/** A spawned server answering from the case's recording, for the duration of one describe block. */
function useSession(fixture: string): () => StdioSession {
  let endpoint: Awaited<ReturnType<typeof chainEndpoint>> | undefined;
  let session: StdioSession | undefined;

  beforeAll(async () => {
    endpoint = await chainEndpoint('ethereum', fixture);
    session = await connectStdio({ RPC_URL_ETHEREUM: endpoint.rpcUrl });
  }, 120_000);

  afterAll(async () => {
    await session?.close();
    await endpoint?.stop();
  });

  return () => {
    if (!session) throw new Error('session not started');
    return session;
  };
}

const labelled = CASES.map((c) => ({ ...c, label: c.label ?? c.tool }));

describe.each(labelled.filter((c) => c.expectError === undefined))(
  '$label call',
  { timeout: SPAWN_TEST_TIMEOUT_MS },
  ({ tool, validArgs, fixture }) => {
    const session = useSession(fixture);

    it('succeeds with structured content that satisfies its outputSchema', async () => {
      const { client } = session();
      const { tools } = await client.listTools();
      const outputSchema = tools.find((t) => t.name === tool)?.outputSchema;
      expect(outputSchema).toBeDefined();
      const result = await client.callTool({ name: tool, arguments: validArgs });
      expect(result.isError).toBeFalsy();
      const validate = new AjvJsonSchemaValidator().getValidator(outputSchema as never);
      const verdict = validate(result.structuredContent);
      expect(verdict.errorMessage).toBeUndefined();
      expect(verdict.valid).toBe(true);
    });
  },
);

describe.each(labelled.filter((c) => c.expectError !== undefined))(
  '$label call',
  { timeout: SPAWN_TEST_TIMEOUT_MS },
  ({ tool, validArgs, fixture, expectError }) => {
    const session = useSession(fixture);

    it('fails with the expected error code', async () => {
      const result = await session().client.callTool({ name: tool, arguments: validArgs });
      expect(result.isError).toBe(true);
      const [content] = result.content as { type: string; text: string }[];
      expect(JSON.parse(content?.text ?? '{}')).toMatchObject({ code: expectError });
    });
  },
);
