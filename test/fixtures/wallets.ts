import type { Address } from 'viem';
import type { ChainId } from '../../src/chains.js';

/**
 * Reference wallet for token discovery on ethereum (test/chain/indexer.test.ts).
 *
 * `0x40B3…E489` is a publicly labelled exchange custody address (an EOA, no code) chosen because, at
 * PINNED.ethereum, it holds native ETH and four ERC-20s that have a Chainlink USD feed in
 * src/protocols/chainlink/feeds.ts (WETH, USDC, USDT, LINK), and because its full non-zero token
 * list (about 330 entries when chosen) stays under DISCOVERY_CANDIDATE_CAP, so discovery is not
 * truncated before it reaches the priced tokens. Most well-known addresses hold more than 1 000
 * airdropped tokens and would be truncated. Ethereum WBTC is unpriced and not counted.
 *
 * alchemy_getTokenBalances reports current state, not state at the pinned block, so the chain test
 * only asserts that the discovered set contains these tokens; their balances at the pinned block
 * are checked separately through anvil.
 */
export const DISCOVERY_WALLET: { owner: Address; pricedTokens: Record<string, Address> } = {
  owner: '0x40B38765696e3d5d8d9d834D8AaD4bB6e418E489',
  pricedTokens: {
    WETH: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
    USDC: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    USDT: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
    LINK: '0x514910771AF9Ca656af840dff83E8264EcF986CA',
  },
};

/**
 * Reference wallets for Aave v3 positions (test/chain/aave-positions.test.ts); expected values are in
 * test/fixtures/aave-positions.<chain>.json. Each was found with `cast logs` over the market's Pool in
 * 10-block windows (the provider's eth_getLogs range limit) just before the pinned block, keeping the
 * first candidate whose `getUserAccountData` at the pinned block fit the role:
 *
 * - borrower.ethereum: `Borrow` onBehalfOf in blocks 26_499_663–26_499_762 (event at 26_499_689); an EOA
 *   with six reserves (four collateral, two variable debts) and e-mode category 40.
 * - supplierEthereum: `Supply` onBehalfOf in blocks 26_499_713–26_499_762 (event at 26_499_761); an EOA
 *   with collateral and zero debt, plus a small supply not used as collateral.
 * - unusedEthereum: a freshly generated random address (no code, nonce 0, zero account data).
 * - borrower.base: `Borrow` onBehalfOf in blocks 62_610_961–62_611_110 (event at 62_611_058).
 * - borrower.arbitrum: `Borrow` onBehalfOf in blocks 527_782_024–527_782_323 (event at 527_782_316).
 * - borrower.polygon: `Borrow` onBehalfOf in blocks 98_004_350–98_004_499 (event at 98_004_492).
 */
export const AAVE_WALLETS: {
  borrower: Record<ChainId, Address>;
  supplierEthereum: Address;
  unusedEthereum: Address;
} = {
  borrower: {
    ethereum: '0xa18Ce9B63ac6cb0b30ed3FC97522688e432aFAe5',
    base: '0x447E34965cefA772543Df4BEd60A2ad2FA96A6C0',
    arbitrum: '0x0f66E3fb1CE72fA42ACc2122B3A232BeeEbd862b',
    polygon: '0xB5999125353DD94a5Be96B3b23B32D0aBC19f9f7',
  },
  supplierEthereum: '0x83d8b74721fa3B0b7FdfC1F93238a8A0dEF50C0B',
  unusedEthereum: '0xd0123bfa0Bc20306fbecDa51FD802f796042CAe7',
};

/**
 * Reference wallets for Uniswap v3 positions (test/chain/uniswap-positions.test.ts); expected values
 * are in test/fixtures/uniswap-positions.<chain>.json. Each owner was found with `eth_getLogs` for the
 * position manager's `IncreaseLiquidity` in 10-block windows (the provider's eth_getLogs range limit)
 * just before the pinned block. For each token id, `ownerOf` at the pinned block gave the owner,
 * which had to be an EOA (no code) with at most 12 NFTs; the owner's NFTs were then classified at the
 * pinned block (liquidity or tokens owed, pool tick from slot0) and the first owner fitting the role
 * was kept:
 *
 * - ethereum: one wallet with both an in-range and an out-of-range open position (the search kept the
 *   first owner with both and at most four open NFTs). `IncreaseLiquidity` in blocks 26_499_624–26_499_633
 *   (event at 26_499_633, token 1411437). Four NFTs: one in range (1404174), two out of range
 *   (1411409 holds only token0, 1411437 only token1) and one closed (1411411).
 * - base: an owner with exactly one open position; `IncreaseLiquidity` in blocks 62_609_382–62_609_391
 *   (event at 62_609_390, token 6691004). Three NFTs, two of them closed.
 * - arbitrum: same rule; `IncreaseLiquidity` in blocks 527_781_025–527_781_034 (event at 527_781_030,
 *   token 5786617). Six NFTs, five of them closed.
 * - polygon: same rule; `IncreaseLiquidity` in blocks 98_004_251–98_004_260 (event at 98_004_251,
 *   token 3007967). One NFT.
 * - emptyEthereum: the freshly generated random address already used as `AAVE_WALLETS.unusedEthereum`
 *   (no code, nonce 0, no NFTs).
 */
export const UNISWAP_WALLETS: { owner: Record<ChainId, Address>; emptyEthereum: Address } = {
  owner: {
    ethereum: '0x32A5Fb05B9F5eb0C64F68affcD1c33EBbe763C26',
    base: '0x430988e53A91B166Ca6a5c318D6dB2AC72CfB894',
    arbitrum: '0xA41e19CE5268B7D44F5c179c36B3756cE0988807',
    polygon: '0x042ECee4d4CD87242f089f8fa18fDCb345645951',
  },
  emptyEthereum: AAVE_WALLETS.unusedEthereum,
};

/**
 * Reference wallet for get_large_movements wallet mode (test/chain/large-movements.test.ts); expected
 * transfers are in test/fixtures/large-movements.ethereum.json. Found as the sender of a 19 482 DAI
 * `Transfer` in blocks 26_499_754–26_499_763 (event at 26_499_757, log 16), then kept because
 * alchemy_getAssetTransfers over the 60 minutes (299 blocks at the measured 12.036 s) ending at
 * PINNED.ethereum returns only 14 transfers (7 each way, one page per direction), all in DAI or USDC,
 * which have Chainlink USD feeds.
 * It is a contract (has code), not an EOA: wallet mode accepts any address.
 */
export const LARGE_MOVEMENTS_WALLET: Address = '0x5777d92f208679DB4b9778590Fa3CAB3aC9e2168';
