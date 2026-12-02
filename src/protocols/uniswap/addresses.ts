import type { Address, Hex } from 'viem';
import type { ChainId } from '../../chains.js';

export interface UniswapV3Deployment {
  factory: Address;
  positionManager: Address;
  quoterV2: Address;
  /** keccak256 of the pool creation code; pools live at CREATE2(factory, salt, this hash). */
  poolInitCodeHash: Hex;
}

// Source: https://github.com/Uniswap/sdks/blob/main/sdks/v3-sdk/src/constants.ts
// (poolInitCodeHash: this value for every chain except zkSync, none of which is supported here).
const POOL_INIT_CODE_HASH: Hex =
  '0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54';

// Checked on-chain by test/chain/pool-state.test.ts: periphery factory() equals `factory`, and the
// wrapped-native/USDC pool returned by factory.getPool passes the CREATE2 check in readPoolState.
export const UNISWAP_V3: Record<ChainId, UniswapV3Deployment> = {
  // Source: https://developers.uniswap.org/docs/protocols/v3/deployments/v3-ethereum-deployments
  ethereum: {
    factory: '0x1F98431c8aD98523631AE4a59f267346ea31F984',
    positionManager: '0xC36442b4a4522E871399CD717aBDD847Ab11FE88',
    quoterV2: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e',
    poolInitCodeHash: POOL_INIT_CODE_HASH,
  },
  // Source: https://developers.uniswap.org/docs/protocols/v3/deployments/v3-base-deployments
  base: {
    factory: '0x33128a8fC17869897dcE68Ed026d694621f6FDfD',
    positionManager: '0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1',
    quoterV2: '0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a',
    poolInitCodeHash: POOL_INIT_CODE_HASH,
  },
  // Source: https://developers.uniswap.org/docs/protocols/v3/deployments/v3-arbitrum-deployments
  arbitrum: {
    factory: '0x1F98431c8aD98523631AE4a59f267346ea31F984',
    positionManager: '0xC36442b4a4522E871399CD717aBDD847Ab11FE88',
    quoterV2: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e',
    poolInitCodeHash: POOL_INIT_CODE_HASH,
  },
  // Source: https://developers.uniswap.org/docs/protocols/v3/deployments/v3-polygon-deployments
  polygon: {
    factory: '0x1F98431c8aD98523631AE4a59f267346ea31F984',
    positionManager: '0xC36442b4a4522E871399CD717aBDD847Ab11FE88',
    quoterV2: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e',
    poolInitCodeHash: POOL_INIT_CODE_HASH,
  },
};

/** Fee tiers enabled on every supported chain, in hundredths of a basis point. */
export const FEE_TIERS = [100, 500, 3000, 10000] as const;

// SwapRouter02 (V2 + V3 swaps), from Uniswap's official deployment pages:
//   https://developers.uniswap.org/docs/protocols/v3/deployments/v3-<chain>-deployments
// Code existence at each address is checked by test/contract/abi.test.ts (recorded eth_getCode).
export const SWAP_ROUTER_02: Record<ChainId, Address> = {
  ethereum: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45',
  base: '0x2626664c2603336E57B271c5C0b26F421741e481',
  arbitrum: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45',
  polygon: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45',
};
