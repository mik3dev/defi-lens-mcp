import { type Abi, type Address, type Hex, isAddressEqual } from 'viem';
import type { ChainId } from '../../chains.js';
import type { AppContext } from '../../context.js';
import { pinBlock } from '../../lib/blocks.js';
import { aavePoolCallAbi } from '../../protocols/aave/abis.js';
import { resolveMarket } from '../../protocols/aave/market.js';
import { erc20CallAbi } from '../../protocols/erc20/abi.js';
import { readTokens } from '../../protocols/erc20/tokens.js';
import { positionManagerCallAbi, swapRouter02Abi } from '../../protocols/uniswap/abis.js';
import { SWAP_ROUTER_02, UNISWAP_V3 } from '../../protocols/uniswap/addresses.js';
import { abiHasSelector } from './decode.js';
import type { AbiHit } from './types.js';

function knownAddressAbi(chain: ChainId, address: Address): Abi | undefined {
  if (isAddressEqual(address, UNISWAP_V3[chain].positionManager)) return positionManagerCallAbi;
  if (isAddressEqual(address, SWAP_ROUTER_02[chain])) return swapRouter02Abi;
  return undefined;
}

async function isAavePool(ctx: AppContext, chain: ChainId, address: Address): Promise<boolean> {
  try {
    const market = await resolveMarket(ctx, chain, await pinBlock(ctx, chain));
    return isAddressEqual(market.pool, address);
  } catch {
    return false;
  }
}

/**
 * True for the contracts whose ABI is hard-coded here: the Uniswap position manager, SwapRouter02
 * and the Aave pool of `chain`. Unlike the ERC-20 ABI this is not duck typing: it is address-based.
 */
export async function isKnownProtocolContract(
  ctx: AppContext,
  chain: ChainId,
  address: Address,
): Promise<boolean> {
  return knownAddressAbi(chain, address) !== undefined || (await isAavePool(ctx, chain, address));
}

async function isToken(ctx: AppContext, chain: ChainId, address: Address): Promise<boolean> {
  try {
    const tokens = await readTokens(ctx, chain, [address], await pinBlock(ctx, chain));
    return (tokens.get(address) ?? null) !== null;
  } catch {
    return false;
  }
}

const wanted = (abi: Abi, selector: Hex | undefined): boolean =>
  selector === undefined || abiHasSelector(abi, selector);

/**
 * Built-in ABIs: the Uniswap position manager and SwapRouter02 and the Aave pool at their known
 * addresses, and the ERC-20 functions on a recognised token. With a `selector`, an ABI is offered
 * only when it declares that function, which also skips the on-chain checks that cannot apply.
 * The ERC-20 ABI is never offered without a selector: it would hide a token's fuller ABI.
 */
export async function builtinLookup(
  ctx: AppContext,
  chain: ChainId,
  address: Address,
  selector?: Hex,
): Promise<AbiHit | null> {
  const known = knownAddressAbi(chain, address);
  if (known) return { abi: known };
  if (wanted(aavePoolCallAbi, selector) && (await isAavePool(ctx, chain, address))) {
    return { abi: aavePoolCallAbi };
  }
  if (
    selector !== undefined &&
    wanted(erc20CallAbi, selector) &&
    (await isToken(ctx, chain, address))
  ) {
    return { abi: erc20CallAbi };
  }
  return null;
}
