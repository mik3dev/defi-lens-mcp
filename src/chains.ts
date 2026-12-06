import type { Address, Chain, PublicClient } from 'viem';
import { arbitrum, base, mainnet, polygon } from 'viem/chains';
import type { AppContext } from './context.js';
import { AppError } from './lib/errors.js';

export const CHAIN_IDS = ['ethereum', 'base', 'arbitrum', 'polygon'] as const;
export type ChainId = (typeof CHAIN_IDS)[number];

/** Sentinel address that stands for the chain's native currency. */
export const NATIVE_ADDRESS = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';

export interface ChainMeta {
  id: ChainId;
  chainId: number;
  viemChain: Chain;
  blockTimeSeconds: number;
  nativeSymbol: string;
  wrappedNative: Address;
  hubTokens: Address[];
  alchemySubdomain: string;
}

function meta(
  id: ChainId,
  viemChain: Chain,
  blockTimeSeconds: number,
  nativeSymbol: string,
  wrappedNative: Address,
  alchemySubdomain: string,
  otherHubs: Address[],
): ChainMeta {
  return {
    id,
    chainId: viemChain.id,
    viemChain,
    blockTimeSeconds,
    nativeSymbol,
    wrappedNative,
    hubTokens: [wrappedNative, ...otherHubs],
    alchemySubdomain,
  };
}

// Wrapped-native addresses are checked on-chain by test/chain/erc20.test.ts; every hub token
// (symbol and decimals) by test/chain/hub-tokens.test.ts.
// Hubs are intermediate tokens for multi-hop swap routes: wrapped native first, then USDC, USDT,
// DAI, WBTC (and bridged USDC.e). A token is listed only when an official source gives its address.
export const CHAINS: Record<ChainId, ChainMeta> = {
  ethereum: meta(
    'ethereum',
    mainnet,
    12,
    'ETH',
    '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
    'eth-mainnet',
    [
      // USDC: https://developers.circle.com/stablecoins/usdc-contract-addresses
      '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
      // USDT: https://tether.to/en/supported-protocols/
      '0xdAC17F958D2ee523a2206206994597C13D831ec7',
      // DAI: https://chainlog.sky.money/api/mainnet/active.json (MCD_DAI)
      '0x6B175474E89094C44Da98b954EedeAC495271d0F',
      // WBTC: https://wbtc.network/transparency
      '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599',
    ],
  ),
  // Block time 0.2 s: measured over 100 000 base blocks on 2026-12-06 (was 2, phase 2 finding 3).
  base: meta(
    'base',
    base,
    0.2,
    'ETH',
    '0x4200000000000000000000000000000000000006',
    'base-mainnet',
    [
      // USDC: https://developers.circle.com/stablecoins/usdc-contract-addresses
      '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      // Bridged USDT and DAI: Superchain token list https://static.optimism.io/optimism.tokenlist.json
      '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2',
      '0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb',
      // WBTC omitted: no official source (wbtc.network, BitGo, Superchain list) gives a Base address.
    ],
  ),
  arbitrum: meta(
    'arbitrum',
    arbitrum,
    0.25,
    'ETH',
    '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1',
    'arb-mainnet',
    [
      // USDC: https://developers.circle.com/stablecoins/usdc-contract-addresses
      '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
      // USDT (USDT0 token): https://docs.usdt0.to/technical-documentation/deployments
      '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9',
      // Bridged DAI, WBTC, USDC.e: https://tokenlist.arbitrum.io/ArbTokenLists/arbed_coingecko.json
      // (DAI, WBTC) and arbed_uniswap_labs_default.json (USDC.e), the Arbitrum bridge token lists
      '0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1',
      '0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f',
      '0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8',
    ],
  ),
  polygon: meta(
    'polygon',
    polygon,
    2,
    'POL',
    '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270',
    'polygon-mainnet',
    [
      // USDC: https://developers.circle.com/stablecoins/usdc-contract-addresses
      '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
      // USDT (USDT0 token): https://docs.usdt0.to/technical-documentation/deployments
      '0xc2132D05D31c914a87C6611C10748AEb04B58e8F',
      // PoS-bridged DAI, WBTC, USDC.e: https://docs.polygon.technology/pos/reference/mapped-tokens
      '0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063',
      '0x1BFD67037B42Cf73acF2047067bd4F2C47D9BfD6',
      '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174',
    ],
  ),
};

/** Alchemy RPC URL for a chain. The result contains the key: treat it as a secret. */
export function alchemyUrl(chain: ChainId, apiKey: string): string {
  return `https://${CHAINS[chain].alchemySubdomain}.g.alchemy.com/v2/${apiKey}`;
}

export function getClient(ctx: AppContext, chain: ChainId): PublicClient {
  const client = ctx.clients[chain];
  if (!client) {
    throw new AppError(
      'CHAIN_NOT_CONFIGURED',
      `Chain ${chain} is not configured: set RPC_URL_${chain.toUpperCase()} or ALCHEMY_API_KEY`,
    );
  }
  return client;
}
