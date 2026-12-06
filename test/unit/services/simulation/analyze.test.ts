import {
  type Address,
  concatHex,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  type Hex,
  parseAbi,
  parseAbiItem,
  toEventSelector,
  zeroHash,
} from 'viem';
import { describe, expect, it } from 'vitest';
import { NATIVE_ADDRESS } from '../../../../src/chains.js';
import {
  decodeRevert,
  extractApprovals,
  extractTransfers,
  riskFlags,
  UNLIMITED_THRESHOLD,
} from '../../../../src/services/simulation/analyze.js';
import type { NormalizedSim, SimLog } from '../../../../src/services/simulation/types.js';

const TOKEN = '0x1111111111111111111111111111111111111111' as Address;
const A = '0x2222222222222222222222222222222222222222' as Address;
const B = '0x3333333333333333333333333333333333333333' as Address;
const MAX256 = 2n ** 256n - 1n;
const MAX96 = 2n ** 96n - 1n;

const ABI = {
  transferErc20: parseAbiItem(
    'event Transfer(address indexed from, address indexed to, uint256 value)',
  ),
  transferErc721: parseAbiItem(
    'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)',
  ),
  approvalErc20: parseAbiItem(
    'event Approval(address indexed owner, address indexed spender, uint256 value)',
  ),
  approvalErc721: parseAbiItem(
    'event Approval(address indexed owner, address indexed spender, uint256 indexed tokenId)',
  ),
  approvalForAll: parseAbiItem(
    'event ApprovalForAll(address indexed owner, address indexed operator, bool approved)',
  ),
} as const;

function erc20Transfer(from: Address, to: Address, value: bigint): SimLog {
  const topics = encodeEventTopics({
    abi: [ABI.transferErc20],
    eventName: 'Transfer',
    args: { from, to },
  });
  return {
    address: TOKEN,
    topics: topics as Hex[],
    data: encodeAbiParameters([{ type: 'uint256' }], [value]),
  };
}
function erc721Transfer(from: Address, to: Address, tokenId: bigint): SimLog {
  const topics = encodeEventTopics({
    abi: [ABI.transferErc721],
    eventName: 'Transfer',
    args: { from, to, tokenId },
  });
  return { address: TOKEN, topics: topics as Hex[], data: '0x' };
}
function erc20Approval(owner: Address, spender: Address, value: bigint): SimLog {
  const topics = encodeEventTopics({
    abi: [ABI.approvalErc20],
    eventName: 'Approval',
    args: { owner, spender },
  });
  return {
    address: TOKEN,
    topics: topics as Hex[],
    data: encodeAbiParameters([{ type: 'uint256' }], [value]),
  };
}
function erc721Approval(owner: Address, spender: Address, tokenId: bigint): SimLog {
  const topics = encodeEventTopics({
    abi: [ABI.approvalErc721],
    eventName: 'Approval',
    args: { owner, spender, tokenId },
  });
  return { address: TOKEN, topics: topics as Hex[], data: '0x' };
}
function approvalForAll(owner: Address, operator: Address, approved: boolean): SimLog {
  const topics = encodeEventTopics({
    abi: [ABI.approvalForAll],
    eventName: 'ApprovalForAll',
    args: { owner, operator },
  });
  return {
    address: TOKEN,
    topics: topics as Hex[],
    data: encodeAbiParameters([{ type: 'bool' }], [approved]),
  };
}

function sim(overrides: Partial<NormalizedSim> = {}): NormalizedSim {
  return {
    backend: 'rpc',
    status: 'success',
    revertData: null,
    gasUsed: 21000n,
    blockNumber: 1n,
    degraded: false,
    logs: [],
    nativeTransfers: [],
    balanceDiffs: [],
    ...overrides,
  };
}

const TRANSFER_TOPIC = toEventSelector('Transfer(address,address,uint256)');

describe('extractTransfers', () => {
  it('decodes an ERC-20 Transfer', () => {
    expect(extractTransfers(sim({ logs: [erc20Transfer(A, B, 42n)] }))).toEqual([
      { standard: 'erc20', token: TOKEN, from: A, to: B, amount: 42n },
    ]);
  });
  it('decodes an ERC-721 Transfer', () => {
    expect(extractTransfers(sim({ logs: [erc721Transfer(A, B, 7n)] }))).toEqual([
      { standard: 'erc721', token: TOKEN, from: A, to: B, tokenId: 7n },
    ]);
  });
  it('maps native transfers', () => {
    const result = extractTransfers(sim({ nativeTransfers: [{ from: A, to: B, value: 5n }] }));
    expect(result).toEqual([
      { standard: 'native', token: NATIVE_ADDRESS, from: A, to: B, amount: 5n },
    ]);
  });
  it('ignores a Transfer log with 2 topics', () => {
    const log: SimLog = { address: TOKEN, topics: [TRANSFER_TOPIC, zeroHash], data: '0x' };
    expect(extractTransfers(sim({ logs: [log] }))).toEqual([]);
  });
  it('ignores an ERC-20 Transfer log with undecodable data', () => {
    const log = { ...erc20Transfer(A, B, 1n), data: '0x1234' as Hex };
    expect(extractTransfers(sim({ logs: [log] }))).toEqual([]);
  });
  it('ignores unrelated logs', () => {
    const log: SimLog = { address: TOKEN, topics: [zeroHash], data: '0x' };
    expect(extractTransfers(sim({ logs: [log] }))).toEqual([]);
  });
  it('returns [] for a degraded sim', () => {
    expect(extractTransfers(sim({ degraded: true, logs: null, nativeTransfers: null }))).toEqual(
      [],
    );
  });
});

describe('extractApprovals', () => {
  it('flags uint256 max as unlimited', () => {
    const [r] = extractApprovals(sim({ logs: [erc20Approval(A, B, MAX256)] }));
    expect(r).toEqual({
      standard: 'erc20',
      token: TOKEN,
      owner: A,
      spender: B,
      amount: MAX256,
      unlimited: true,
    });
  });
  it('flags uint96 max as unlimited', () => {
    expect(UNLIMITED_THRESHOLD).toBe(MAX96);
    expect(extractApprovals(sim({ logs: [erc20Approval(A, B, MAX96)] }))[0]?.unlimited).toBe(true);
  });
  it('does not flag a small approval', () => {
    expect(extractApprovals(sim({ logs: [erc20Approval(A, B, 1000n)] }))[0]?.unlimited).toBe(false);
  });
  it('decodes an ERC-721 Approval', () => {
    expect(extractApprovals(sim({ logs: [erc721Approval(A, B, 9n)] }))).toEqual([
      { standard: 'erc721', token: TOKEN, owner: A, spender: B, tokenId: 9n, unlimited: false },
    ]);
  });
  it('decodes ApprovalForAll true and false', () => {
    expect(extractApprovals(sim({ logs: [approvalForAll(A, B, true)] }))).toEqual([
      { standard: 'all', token: TOKEN, owner: A, spender: B, approved: true, unlimited: true },
    ]);
    expect(extractApprovals(sim({ logs: [approvalForAll(A, B, false)] }))[0]).toMatchObject({
      approved: false,
      unlimited: false,
    });
  });
  it('ignores malformed logs and degraded sims', () => {
    const bad: SimLog = { ...erc20Approval(A, B, 1n), data: '0x' };
    expect(extractApprovals(sim({ logs: [bad] }))).toEqual([]);
    expect(extractApprovals(sim({ degraded: true, logs: null }))).toEqual([]);
  });
});

describe('decodeRevert', () => {
  const errorString = (s: string): Hex =>
    concatHex(['0x08c379a0', encodeAbiParameters([{ type: 'string' }], [s])]);

  it('decodes Error(string)', () => {
    expect(decodeRevert(errorString('ERC20: transfer amount exceeds balance'))).toBe(
      'ERC20: transfer amount exceeds balance',
    );
  });
  it('sanitizes control characters', () => {
    expect(decodeRevert(errorString('bad\u0000\u001b[31m reason\n'))).toBe('bad[31m reason');
  });
  it('truncates to 256 characters', () => {
    expect(decodeRevert(errorString('x'.repeat(400)))).toBe('x'.repeat(256));
  });
  it('handles an Error(string) that sanitizes to empty', () => {
    expect(decodeRevert(errorString('\u0000\u0007'))).toBe('Reverted with an empty reason');
  });
  it('decodes Panic(uint256)', () => {
    expect(
      decodeRevert('0x4e487b710000000000000000000000000000000000000000000000000000000000000011'),
    ).toBe('Panic(0x11)');
  });
  it('decodes a custom error from the abi', () => {
    const abi = parseAbi(['error Nope(address who, uint256 n)']);
    const data = encodeErrorResult({ abi, errorName: 'Nope', args: [A, 3n] });
    expect(decodeRevert(data, abi)).toBe(`Nope(${A}, 3)`);
  });
  it('sanitizes and caps custom error arguments', () => {
    const abi = parseAbi(['error Msg(string reason)']);
    const enc = (reason: string): Hex =>
      encodeErrorResult({ abi, errorName: 'Msg', args: [reason] });
    expect(decodeRevert(enc('a\u0000\u001b[31mb\n'), abi)).toBe('Msg(a[31mb)');
    const long = decodeRevert(enc('y'.repeat(1000)), abi);
    expect(long?.length).toBeLessThanOrEqual(256);
  });
  it('formats tuple and address custom error arguments like decoded call arguments', () => {
    const abi = parseAbi(['error Bad((address who, uint256 n) item)']);
    const data = encodeErrorResult({
      abi,
      errorName: 'Bad',
      args: [{ who: A.toLowerCase() as Address, n: 3n }],
    });
    expect(decodeRevert(data, abi)).toBe(`Bad({"who":"${A}","n":"3"})`);
  });
  it('falls back to the selector for an Error(string) payload that does not decode', () => {
    expect(decodeRevert('0x08c379a0deadbeef')).toBe('Custom error 0x08c379a0');
  });
  it('falls back to the selector when the error name sanitizes to empty', () => {
    const abi = [{ type: 'error', name: '\u0007', inputs: [] }] as const;
    const data = encodeErrorResult({ abi, errorName: '\u0007' });
    expect(decodeRevert(data, abi)).toBe(`Custom error ${data.slice(0, 10)}`);
  });
  it('falls back to the selector for unknown errors', () => {
    expect(decodeRevert('0xdeadbeef')).toBe('Custom error 0xdeadbeef');
    expect(decodeRevert('0xdeadbeef00', parseAbi(['error Nope()']))).toBe(
      'Custom error 0xdeadbeef',
    );
  });
  it('returns null for empty or null', () => {
    expect(decodeRevert('0x')).toBeNull();
    expect(decodeRevert(null)).toBeNull();
  });
});

describe('riskFlags', () => {
  const target = { hasCode: false, abiSource: null } as const;

  it('flags REVERTS and DEGRADED_SIMULATION', () => {
    expect(riskFlags(sim({ status: 'reverted' }), A, [], target)).toEqual(['REVERTS']);
    expect(
      riskFlags(sim({ degraded: true, logs: null, balanceDiffs: null }), A, [], target),
    ).toContain('DEGRADED_SIMULATION');
  });
  it('flags UNLIMITED_APPROVAL only when granted by from', () => {
    const approvals = extractApprovals(sim({ logs: [erc20Approval(A, B, MAX256)] }));
    expect(riskFlags(sim(), A, approvals, target)).toContain('UNLIMITED_APPROVAL');
    expect(riskFlags(sim(), B, approvals, target)).not.toContain('UNLIMITED_APPROVAL');
  });
  it('flags APPROVAL_FOR_ALL only when from sets it true', () => {
    const on = extractApprovals(sim({ logs: [approvalForAll(A, B, true)] }));
    const off = extractApprovals(sim({ logs: [approvalForAll(A, B, false)] }));
    expect(riskFlags(sim(), A, on, target)).toContain('APPROVAL_FOR_ALL');
    expect(riskFlags(sim(), B, on, target)).not.toContain('APPROVAL_FOR_ALL');
    expect(riskFlags(sim(), A, off, target)).not.toContain('APPROVAL_FOR_ALL');
  });
  it('flags NET_OUTFLOW_NO_INFLOW', () => {
    const diffs = (d: bigint[]): NormalizedSim =>
      sim({ balanceDiffs: d.map((diff) => ({ token: TOKEN, diff })) });
    expect(riskFlags(diffs([-5n]), A, [], target)).toContain('NET_OUTFLOW_NO_INFLOW');
    expect(riskFlags(diffs([-5n, 3n]), A, [], target)).not.toContain('NET_OUTFLOW_NO_INFLOW');
    expect(riskFlags(sim({ balanceDiffs: null }), A, [], target)).not.toContain(
      'NET_OUTFLOW_NO_INFLOW',
    );
  });
  describe('with USD values (usdOf)', () => {
    const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2' as Address;
    const SPAM = '0x4444444444444444444444444444444444444444' as Address;
    const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' as Address;
    const NOFEED = '0x5555555555555555555555555555555555555555' as Address;
    const diffs = (d: Array<[Address, bigint]>): NormalizedSim =>
      sim({ balanceDiffs: d.map(([token, diff]) => ({ token, diff })) });
    // 1 unit of diff = $1 for priced tokens; SPAM and NOFEED have no price.
    const usdOf = (token: Address, diff: bigint): number | null =>
      token === SPAM || token === NOFEED ? null : Number(diff);
    const flagged = (s: NormalizedSim): boolean =>
      riskFlags(s, A, [], target, usdOf).includes('NET_OUTFLOW_NO_INFLOW');

    it('ignores an inflow without a price, so an airdropped token cannot hide an outflow', () => {
      expect(
        flagged(
          diffs([
            [WETH, -5n],
            [SPAM, 1000n],
          ]),
        ),
      ).toBe(true);
    });
    it('accepts a priced inflow of comparable value (a swap)', () => {
      expect(
        flagged(
          diffs([
            [WETH, -1000n],
            [USDC, 990n],
          ]),
        ),
      ).toBe(false);
    });
    // Phase 6 finding 2: a drain that sends back a few wei of a priced token was not flagged.
    it('flags a priced inflow worth less than 1 % of a fully priced outflow (dust)', () => {
      expect(
        flagged(
          diffs([
            [USDC, -100_000n],
            [WETH, 999n],
          ]),
        ),
      ).toBe(true);
      expect(
        flagged(
          diffs([
            [USDC, -100_000n],
            [WETH, 1000n],
          ]),
        ),
      ).toBe(false);
    });
    it('compares against the priced outflows when some outflow has no price', () => {
      // An extra unpriced outflow must not switch the check off and let dust clear a drain.
      expect(
        flagged(
          diffs([
            [USDC, -100_000n],
            [NOFEED, -1n],
            [WETH, 999n],
          ]),
        ),
      ).toBe(true);
      expect(
        flagged(
          diffs([
            [USDC, -100_000n],
            [NOFEED, -1n],
            [WETH, 1000n],
          ]),
        ),
      ).toBe(false);
    });
    it('keeps the literal rule when no outflow has a price (values cannot be compared)', () => {
      expect(
        flagged(
          diffs([
            [NOFEED, -100_000n],
            [WETH, 1n],
          ]),
        ),
      ).toBe(false);
      expect(flagged(diffs([[NOFEED, -100_000n]]))).toBe(true);
    });
    it('counts any positive diff as inflow without usdOf', () => {
      expect(
        riskFlags(
          diffs([
            [WETH, -5n],
            [SPAM, 1000n],
          ]),
          A,
          [],
          target,
        ),
      ).not.toContain('NET_OUTFLOW_NO_INFLOW');
    });
  });
  it('flags UNVERIFIED_CONTRACT', () => {
    expect(riskFlags(sim(), A, [], { hasCode: true, abiSource: null })).toContain(
      'UNVERIFIED_CONTRACT',
    );
    expect(riskFlags(sim(), A, [], { hasCode: true, abiSource: 'signature-db' })).toContain(
      'UNVERIFIED_CONTRACT',
    );
    expect(riskFlags(sim(), A, [], { hasCode: true, abiSource: 'sourcify' })).not.toContain(
      'UNVERIFIED_CONTRACT',
    );
    expect(riskFlags(sim(), A, [], { hasCode: false, abiSource: null })).toEqual([]);
  });
});
