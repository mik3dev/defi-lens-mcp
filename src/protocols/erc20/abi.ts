import { parseAbi, parseAbiItem } from 'viem';

export const erc20Abi = parseAbi([
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function balanceOf(address owner) view returns (uint256)',
]);

/** Legacy tokens (e.g. MKR) return `symbol` as bytes32; same selector, different return type. */
export const erc20Bytes32Abi = parseAbi(['function symbol() view returns (bytes32)']);

/** Multicall3 helper used to read native balances inside the same multicall as token balances. */
export const multicall3EthBalanceAbi = parseAbi([
  'function getEthBalance(address addr) view returns (uint256 balance)',
]);

export const transferEvent = parseAbiItem(
  'event Transfer(address indexed from, address indexed to, uint256 value)',
);

/** Standard ERC-20 functions, for decoding calldata (not for calls). */
export const erc20CallAbi = parseAbi([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address owner) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function transferFrom(address from, address to, uint256 amount) returns (bool)',
  'function approve(address spender, uint256 amount) returns (bool)',
]);
