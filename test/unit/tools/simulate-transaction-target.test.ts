import { type Address, encodeAbiParameters, type Hex, toEventSelector } from 'viem';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DecodedCall } from '../../../src/services/abi.js';
import type { NormalizedSim } from '../../../src/services/simulation/types.js';

const mocks = vi.hoisted(() => ({
  getCode: vi.fn(),
  decodeCall: vi.fn(),
  resolveAbi: vi.fn(),
  isKnown: vi.fn(),
  simulate: vi.fn(),
}));

vi.mock('../../../src/chains.js', async (orig) => ({
  ...(await orig<typeof import('../../../src/chains.js')>()),
  getClient: () => ({ getCode: mocks.getCode }),
}));
vi.mock('../../../src/lib/blocks.js', () => ({
  pinBlock: async () => ({ number: 1n, timestamp: 1n }),
}));
vi.mock('../../../src/services/abi.js', () => ({
  decodeCall: mocks.decodeCall,
  resolveAbi: mocks.resolveAbi,
  isKnownProtocolContract: mocks.isKnown,
}));
vi.mock('../../../src/services/simulation/index.js', () => ({
  getBackend: () => ({ simulate: mocks.simulate }),
}));
vi.mock('../../../src/protocols/erc20/tokens.js', () => ({ readTokens: async () => new Map() }));
vi.mock('../../../src/protocols/chainlink/prices.js', () => ({
  getUsdPrices: async () => new Map(),
  staleWarnings: () => [],
}));

const { simulateTransaction } = await import('../../../src/tools/simulate-transaction.js');
const { testContext } = await import('../../helpers/context.js');

const FROM: Address = '0x00000000000000000000000000000000000000a1';
const TO: Address = '0x00000000000000000000000000000000000000b2';
const SIM_BLOCK = 77n;
const ctx = testContext({});

const transferLog = {
  address: TO,
  topics: [
    toEventSelector('Transfer(address,address,uint256)'),
    `0x${FROM.slice(2).padStart(64, '0')}`,
    `0x${TO.slice(2).padStart(64, '0')}`,
  ] as Hex[],
  data: encodeAbiParameters([{ type: 'uint256' }], [5n]),
};

const sim = (over: Partial<NormalizedSim> = {}): NormalizedSim => ({
  backend: 'rpc',
  status: 'success',
  revertData: null,
  gasUsed: 1n,
  blockNumber: SIM_BLOCK,
  degraded: false,
  logs: [],
  nativeTransfers: [],
  balanceDiffs: [],
  ...over,
});

const decoded = (abiSource: DecodedCall['abiSource']): DecodedCall => ({
  functionName: 'f',
  signature: 'f()',
  args: [],
  abiSource,
});

const run = (data = '0x') =>
  simulateTransaction(ctx, { chain: 'ethereum', from: FROM, to: TO, data });

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getCode.mockResolvedValue('0x6000');
  mocks.decodeCall.mockResolvedValue(null);
  mocks.resolveAbi.mockResolvedValue(null);
  mocks.isKnown.mockResolvedValue(false);
  mocks.simulate.mockResolvedValue(sim());
});

describe('simulate_transaction target inspection', () => {
  it('reads the target code at the simulated block', async () => {
    await run();
    expect(mocks.getCode).toHaveBeenCalledWith({ address: TO, blockNumber: SIM_BLOCK });
  });

  it('decodes the call against the code at the simulated block', async () => {
    await run('0xa9059cbb');
    expect(mocks.decodeCall).toHaveBeenCalledWith(ctx, 'ethereum', TO, '0xa9059cbb', SIM_BLOCK);
  });

  it('rejects a blockNumber after the latest block', async () => {
    const input = { chain: 'ethereum', from: FROM, to: TO, blockNumber: '2' } as const;
    await expect(simulateTransaction(ctx, input)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: 'blockNumber is after the latest block 1.',
    });
    expect(mocks.simulate).not.toHaveBeenCalled();
    await expect(simulateTransaction(ctx, { ...input, blockNumber: '1' })).resolves.toBeDefined();
  });

  it('empty data to a verified contract is not flagged', async () => {
    mocks.resolveAbi.mockResolvedValue({ abi: [], source: 'sourcify' });
    expect((await run()).data.riskFlags).not.toContain('UNVERIFIED_CONTRACT');
  });

  it('empty data to a contract without a verified ABI is flagged', async () => {
    expect((await run()).data.riskFlags).toContain('UNVERIFIED_CONTRACT');
  });

  it('a builtin-decoded call to an unverified token keeps abiSource builtin and is flagged', async () => {
    mocks.decodeCall.mockResolvedValue(decoded('builtin'));
    const { data } = await run('0xa9059cbb');
    expect(data.decodedCall?.abiSource).toBe('builtin');
    expect(data.riskFlags).toContain('UNVERIFIED_CONTRACT');
  });

  it('a call to a known protocol contract is not flagged and needs no lookup', async () => {
    mocks.isKnown.mockResolvedValue(true);
    mocks.decodeCall.mockResolvedValue(decoded('builtin'));
    const { data } = await run('0xa9059cbb');
    expect(data.riskFlags).not.toContain('UNVERIFIED_CONTRACT');
    expect(mocks.resolveAbi).not.toHaveBeenCalled();
  });

  it('a Sourcify-verified token call is not flagged', async () => {
    mocks.decodeCall.mockResolvedValue(decoded('builtin'));
    mocks.resolveAbi.mockResolvedValue({ abi: [], source: 'sourcify' });
    expect((await run('0xa9059cbb')).data.riskFlags).not.toContain('UNVERIFIED_CONTRACT');
  });

  it('an unverified proxy whose implementation decodes via Sourcify is still flagged', async () => {
    mocks.decodeCall.mockResolvedValue(decoded('sourcify'));
    const { data } = await run('0xa9059cbb');
    expect(data.decodedCall?.abiSource).toBe('sourcify');
    expect(data.riskFlags).toContain('UNVERIFIED_CONTRACT');
  });

  it('data that does not decode is flagged', async () => {
    expect((await run('0xdeadbeef')).data.riskFlags).toContain('UNVERIFIED_CONTRACT');
  });

  it('a signature-db decoding does not verify the contract', async () => {
    mocks.decodeCall.mockResolvedValue(decoded('signature-db'));
    expect((await run('0xdeadbeef')).data.riskFlags).toContain('UNVERIFIED_CONTRACT');
  });

  it('a target without code is not flagged', async () => {
    mocks.getCode.mockResolvedValue('0x');
    const { data } = await run();
    expect(data.riskFlags).not.toContain('UNVERIFIED_CONTRACT');
    expect(mocks.resolveAbi).not.toHaveBeenCalled();
  });

  it('a revert with a built-in reason does not need the ABI of a known contract', async () => {
    mocks.isKnown.mockResolvedValue(true);
    const revertData = `0x08c379a0${encodeAbiParameters([{ type: 'string' }], ['nope']).slice(2)}`;
    mocks.simulate.mockResolvedValue(sim({ status: 'reverted', revertData: revertData as Hex }));
    const { data } = await run('0xa9059cbb');
    expect(data.revertReason).toBe('nope');
    expect(mocks.resolveAbi).not.toHaveBeenCalled();
  });

  it('ignores transfers and approvals of a reverted transaction', async () => {
    mocks.simulate.mockResolvedValue(sim({ status: 'reverted', logs: [transferLog] }));
    expect((await run()).data.transfers).toEqual([]);
    mocks.simulate.mockResolvedValue(sim({ logs: [transferLog] }));
    expect((await run()).data.transfers).toHaveLength(1);
  });
});
