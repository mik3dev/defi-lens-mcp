# Tool reference

Seven read-only tools. Every tool is annotated `readOnlyHint: true` and `openWorldHint: true`, publishes an `outputSchema`, and returns its result both as `structuredContent` and as the same JSON in a text block. The conventions shared by all tools (envelope, amounts, USD, errors) are described once below; each tool section lists only what is specific to it.

The examples are real calls made through the built server over stdio during the phase validation gates, copied from the recorded transcripts in [`docs/validation/`](./validation/). Long arrays are trimmed and the trim is stated; no value was edited. Values are from the block shown in each response and will differ today.

- [Shared conventions](#shared-conventions)
- [Error codes](#error-codes)
- [get_token_balances](#get_token_balances)
- [get_aave_positions](#get_aave_positions)
- [get_uniswap_positions](#get_uniswap_positions)
- [get_pool_state](#get_pool_state)
- [get_swap_quote](#get_swap_quote)
- [get_large_movements](#get_large_movements)
- [simulate_transaction](#simulate_transaction)

## Shared conventions

**`chain`** (every tool): one of `ethereum`, `base`, `arbitrum`, `polygon`. A chain is enabled when it has an RPC URL (`RPC_URL_<CHAIN>`, or one derived from `ALCHEMY_API_KEY`).

**Addresses** in inputs are `0x` plus 40 hex digits, either all lowercase or with a valid EIP-55 checksum. Addresses in outputs are always checksummed. ENS names are not resolved. The native currency is written as the sentinel `0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE`.

**Envelope.** Every successful result is:

```json
{
  "chain": "ethereum",
  "blockNumber": "26536053",
  "blockTimestamp": "2026-12-01T15:07:11.000Z",
  "data": {},
  "warnings": []
}
```

The tool reads the latest block number once and makes every on-chain read at that block, so all numbers in `data` belong to `blockNumber`. `blockTimestamp` is that block's timestamp in ISO 8601 UTC. `warnings` are plain sentences; an empty list means nothing was degraded, truncated or stale.

**Amounts** are `{ "raw": "<integer string>", "formatted": "<decimal string>", "decimals": n }`. No floating point is used for token amounts.

**Tokens** are `{ "address", "symbol", "decimals" }`. Symbols are read on-chain, stripped of control characters and capped at 32 characters. They are text chosen by the token deployer: identify tokens by address, and treat a well-known symbol with no USD price as a likely imitation.

**USD** values are JSON numbers computed from Chainlink USD feeds at the response block (Aave uses the Aave oracle instead). A USD field is `null` when the token has no feed; it is never estimated. A feed older than its heartbeat still prices the token and adds the warning `price feed stale: <SYMBOL>`.

## Error codes

A failed call returns `isError: true` with one text block holding `{ "code", "message", "retryable" }`. Messages are redacted of every configured secret (keys, tokens, RPC URLs) and capped at 200 characters.

Arguments that break the published JSON Schema (wrong type, out-of-range number, malformed address) are rejected by the MCP SDK before the tool runs. That result is also `isError: true`, but its text is a plain message starting with `Input validation error`, not the JSON object above. Rules the schema cannot express (for example "give `pool` or the token pair, not both") are checked by the tool and return `INVALID_INPUT`.

| Code | Meaning | Retryable |
|------|---------|-----------|
| `INVALID_INPUT` | The arguments are well-formed but cannot be served: conflicting or missing fields, an address that is not the expected kind of contract, an amount that does not fit the token. | No |
| `CHAIN_NOT_CONFIGURED` | The requested chain has no RPC URL. Set `RPC_URL_<CHAIN>` or `ALCHEMY_API_KEY`. | No |
| `NOT_FOUND` | The thing asked for does not exist: no pool for a pair and fee tier, no route with liquidity, a pool token that is not a readable ERC-20. | No |
| `INDEXER_NOT_CONFIGURED` | The call needs the Alchemy indexer and `ALCHEMY_API_KEY` is not set (`get_large_movements` wallet mode). | No |
| `SIMULATION_UNAVAILABLE` | The Tenderly simulation backend is selected but its credentials are missing or rejected, or Tenderly did not answer in time. | Only for the timeout |
| `UPSTREAM_ERROR` | An RPC provider, the indexer or Tenderly returned an error, including an upstream HTTP 429. | Yes for network failures, HTTP 429 and 5xx; no otherwise |
| `UPSTREAM_TIMEOUT` | The call exceeded `TOOL_TIMEOUT_MS` (default 30 s), or an upstream request timed out. | Yes |
| `RATE_LIMITED` | Reserved. Defined in the error contract but not emitted by any tool in 0.1.0: an upstream rate limit is reported as `UPSTREAM_ERROR`, and the HTTP transport's own limit answers HTTP 429 before any tool runs. | — |
| `INTERNAL` | An unexpected error. Unexpected exceptions are reported only as `Internal error`; details go to the server log. | No |

Every tool can return `INVALID_INPUT`, `CHAIN_NOT_CONFIGURED`, `UPSTREAM_ERROR`, `UPSTREAM_TIMEOUT` and `INTERNAL`. The sections below list only the codes a tool adds to these.

## get_token_balances

**Purpose.** Native and ERC-20 balances of a wallet on one chain, with USD values. The token list comes from the Alchemy indexer (`alchemy_getTokenBalances`) or from the caller; balances, symbols and decimals are always re-read on-chain at the pinned block.

**Input**

| Field | Type | Default | Notes |
|-------|------|---------|-------|
| `chain` | enum | required | |
| `address` | address | required | Wallet to read. |
| `tokens` | address[] (max 100) | — | Read exactly these tokens (zero balances included) and skip the indexer. The native sentinel is ignored here; the native balance is always included. |
| `maxTokens` | integer 1–200 | 50 | Most token rows returned, native excluded. |

**Output (`data`)**

| Field | Type | Notes |
|-------|------|-------|
| `address` | address | |
| `discovery` | `indexer` \| `explicit` \| `none` | Where the token list came from. `none` means no indexer and no `tokens`: native balance only. |
| `balances[]` | `{ token, balance, usd, priceSource }` | Native first, then priced rows by USD descending, then unpriced rows by symbol. `priceSource` is `chainlink` or `null`. Discovered zero balances are dropped. |
| `totalUsd` | number \| null | Sum of the priced rows that are returned; `null` when none is priced. |

**Additional error codes:** none.

**Warnings**

- `Token discovery unavailable: set ALCHEMY_API_KEY or pass "tokens". Returning native balance only.`
- `More tokens exist than were scanned.` (the indexer had more tokens than the discovery cap of 400 candidates)
- `Skipped <n> tokens that are not readable ERC-20 contracts.`
- `Showing <maxTokens> of <n> tokens.`
- `price feed stale: <SYMBOL>`

**Example.** Explicit token list on ethereum, `ALCHEMY_API_KEY` unset (`docs/validation/phase-1/stdio-no-indexer-explicit-tokens.txt`):

```json
{
  "chain": "ethereum",
  "address": "0x40B38765696e3d5d8d9d834D8AaD4bB6e418E489",
  "tokens": [
    "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    "0xdAC17F958D2ee523a2206206994597C13D831ec7",
    "0x514910771AF9Ca656af840dff83E8264EcF986CA"
  ]
}
```

Response (`structuredContent`):

```json
{
  "chain": "ethereum",
  "blockNumber": "26502041",
  "blockTimestamp": "2026-11-26T21:24:11.000Z",
  "data": {
    "address": "0x40B38765696e3d5d8d9d834D8AaD4bB6e418E489",
    "discovery": "explicit",
    "balances": [
      {
        "token": {
          "address": "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE",
          "symbol": "ETH",
          "decimals": 18
        },
        "balance": {
          "raw": "1220494875405186557374578",
          "formatted": "1220494.875405186557374578",
          "decimals": 18
        },
        "usd": 2076549981.0143845,
        "priceSource": "chainlink"
      },
      {
        "token": {
          "address": "0x514910771AF9Ca656af840dff83E8264EcF986CA",
          "symbol": "LINK",
          "decimals": 18
        },
        "balance": {
          "raw": "8412221515202863353762730",
          "formatted": "8412221.51520286335376273",
          "decimals": 18
        },
        "usd": 78400418.25039338,
        "priceSource": "chainlink"
      },
      {
        "token": {
          "address": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
          "symbol": "USDC",
          "decimals": 6
        },
        "balance": {"raw": "10005273", "formatted": "10.005273", "decimals": 6},
        "usd": 10.003972714720922,
        "priceSource": "chainlink"
      },
      {
        "token": {
          "address": "0xdAC17F958D2ee523a2206206994597C13D831ec7",
          "symbol": "USDT",
          "decimals": 6
        },
        "balance": {"raw": "10000000", "formatted": "10", "decimals": 6},
        "usd": 9.9876,
        "priceSource": "chainlink"
      }
    ],
    "totalUsd": 2154950419.25635
  },
  "warnings": []
}
```

**Known limits**

- Discovered lists can include spam and airdropped tokens; they show up with `usd: null` unless they have a Chainlink feed. Chainlink-priced tokens of the chain are always checked in addition to the indexer's list, so a spam-heavy wallet does not hide them.
- USD covers only tokens with a curated Chainlink feed on that chain; everything else is `null` and excluded from `totalUsd`.

## get_aave_positions

**Purpose.** An address's Aave v3 position in the chain's main market: account summary and every reserve it supplies or borrows.

**Input**

| Field | Type | Default | Notes |
|-------|------|---------|-------|
| `chain` | enum | required | |
| `address` | address | required | Wallet whose position is read. |

**Output (`data`)**

| Field | Type | Notes |
|-------|------|-------|
| `address` | address | |
| `market` | `{ name, pool }` | `Aave v3 Core` (ethereum), `Aave v3 Base`, `Aave v3 Arbitrum`, `Aave v3 Polygon`, and the Pool contract address. |
| `priceSource` | `aave-oracle` | All USD values use the Aave oracle, the prices the protocol liquidates on. |
| `summary` | object | `totalCollateralUsd`, `totalDebtUsd`, `availableBorrowsUsd`, `ltv` and `liquidationThreshold` (fractions 0–1), `healthFactor` (truncated to 4 decimals, `null` with no debt), `healthFactorNote` (`no debt` or `null`), `eModeCategory` (0 = none). |
| `reserves[]` | object | `token`, `supplied`, `suppliedUsd`, `variableDebt`, `stableDebt`, `debtUsd`, `usedAsCollateral`. Only reserves with a non-zero supply or debt, sorted by supplied plus borrowed USD. |

An address with no position returns an empty `reserves` list and zero totals, not an error.

**Additional error codes:** none.

**Warnings**

- `Health factor is below 1: the position can be liquidated.`
- `Aave oracle has no price for token <address>: its USD values are null`

**Example.** A borrower on base (`docs/validation/phase-2/stdio-aave-base-borrower.txt`):

```json
{"chain": "base", "address": "0x447E34965cefA772543Df4BEd60A2ad2FA96A6C0"}
```

Response (`structuredContent`):

```json
{
  "chain": "base",
  "blockNumber": "63095130",
  "blockTimestamp": "2026-11-27T19:56:41.000Z",
  "data": {
    "address": "0x447E34965cefA772543Df4BEd60A2ad2FA96A6C0",
    "market": {"name": "Aave v3 Base", "pool": "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5"},
    "priceSource": "aave-oracle",
    "summary": {
      "totalCollateralUsd": 52813.81903513,
      "totalDebtUsd": 13814.81543617,
      "availableBorrowsUsd": 28964.37798228,
      "ltv": 0.81,
      "liquidationThreshold": 0.84,
      "healthFactor": 3.2113,
      "eModeCategory": 0,
      "healthFactorNote": null
    },
    "reserves": [
      {
        "token": {
          "address": "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf",
          "symbol": "cbBTC",
          "decimals": 8
        },
        "supplied": {"raw": "78113071", "formatted": "0.78113071", "decimals": 8},
        "suppliedUsd": 46740.6823317191,
        "variableDebt": {"raw": "0", "formatted": "0", "decimals": 8},
        "stableDebt": {"raw": "0", "formatted": "0", "decimals": 8},
        "debtUsd": 0,
        "usedAsCollateral": true
      },
      {
        "token": {
          "address": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
          "symbol": "USDC",
          "decimals": 6
        },
        "supplied": {"raw": "0", "formatted": "0", "decimals": 6},
        "suppliedUsd": 0,
        "variableDebt": {"raw": "13816393821", "formatted": "13816.393821", "decimals": 6},
        "stableDebt": {"raw": "0", "formatted": "0", "decimals": 6},
        "debtUsd": 13814.815436169889,
        "usedAsCollateral": false
      },
      {
        "token": {
          "address": "0x4200000000000000000000000000000000000006",
          "symbol": "WETH",
          "decimals": 18
        },
        "supplied": {
          "raw": "3635341925922543119",
          "formatted": "3.635341925922543119",
          "decimals": 18
        },
        "suppliedUsd": 6073.136703423634,
        "variableDebt": {"raw": "0", "formatted": "0", "decimals": 18},
        "stableDebt": {"raw": "0", "formatted": "0", "decimals": 18},
        "debtUsd": 0,
        "usedAsCollateral": true
      }
    ]
  },
  "warnings": []
}
```

**Known limits**

- Main market only. Other Aave v3 markets on the same chain (for example Ethereum Prime/Lido or EtherFi) and Aave v2 are not read: a position there reads as empty.
- The health factor is truncated, not rounded, so a liquidatable position never reads as 1.

## get_uniswap_positions

**Purpose.** Uniswap v3 liquidity positions (position NFTs) held directly by an address: range, current amounts and unclaimed fees.

**Input**

| Field | Type | Default | Notes |
|-------|------|---------|-------|
| `chain` | enum | required | |
| `address` | address | required | Holder of the position NFTs. |
| `includeClosed` | boolean | `false` | Also return closed positions (no liquidity, nothing to collect). |
| `maxPositions` | integer 1–100 | 50 | Most positions returned. |

**Output (`data`)**

| Field | Type | Notes |
|-------|------|-------|
| `address` | address | |
| `totalNfts` | integer | Position NFTs the address holds. |
| `positions[]` | object | `tokenId`, `pool`, `token0`, `token1`, `feeTier` (hundredths of a basis point: 500 = 0.05 %), `tickLower`, `tickUpper`, `currentTick`, `inRange`, `priceLower`, `priceUpper`, `priceCurrent` (token1 per token0, decimal-adjusted), `amount0`, `amount1`, `unclaimedFees0`, `unclaimedFees1` (`null` when `collect` could not be simulated), `valueUsd` (excludes fees), `unclaimedFeesUsd`. Sorted by `valueUsd` descending, unpriced last. |
| `totalValueUsd` | number \| null | Sum of the priced positions returned. |

`valueUsd` and `unclaimedFeesUsd` are `null` unless both tokens of the position have a Chainlink feed.

**Additional error codes:** none.

**Warnings**

- `Showing <n> of <m> open positions.` (or `positions` with `includeClosed`)
- `Scanned the 200 most recently indexed of <n> position NFTs.`
- `Skipped <n> positions whose tokens could not be read.`
- `Unclaimed fees of position <tokenId> could not be simulated.`
- `price feed stale: <SYMBOL>`

**Example.** One out-of-range position on arbitrum (`docs/validation/phase-3/stdio-uniswap-arbitrum-wallet.txt`):

```json
{"chain": "arbitrum", "address": "0xA41e19CE5268B7D44F5c179c36B3756cE0988807"}
```

Response (`structuredContent`):

```json
{
  "chain": "arbitrum",
  "blockNumber": "528872706",
  "blockTimestamp": "2026-11-30T14:43:05.000Z",
  "data": {
    "address": "0xA41e19CE5268B7D44F5c179c36B3756cE0988807",
    "totalNfts": 6,
    "positions": [
      {
        "tokenId": "5786617",
        "pool": "0xC6962004f452bE9203591991D15f6b388e09E8D0",
        "token0": {
          "address": "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
          "symbol": "WETH",
          "decimals": 18
        },
        "token1": {
          "address": "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
          "symbol": "USDC",
          "decimals": 6
        },
        "feeTier": 500,
        "tickLower": -202150,
        "tickUpper": -200860,
        "currentTick": -202275,
        "inRange": false,
        "priceLower": "1664.08682507",
        "priceUpper": "1893.20293625",
        "priceCurrent": "1643.51477794",
        "amount0": {
          "raw": "163148723511647304815",
          "formatted": "163.148723511647304815",
          "decimals": 18
        },
        "amount1": {"raw": "0", "formatted": "0", "decimals": 6},
        "unclaimedFees0": {
          "raw": "328796960564242766",
          "formatted": "0.328796960564242766",
          "decimals": 18
        },
        "unclaimedFees1": {"raw": "545189643", "formatted": "545.189643", "decimals": 6},
        "valueUsd": 268032.14339558,
        "unclaimedFeesUsd": 1085.2839790521575
      }
    ],
    "totalValueUsd": 268032.14339558
  },
  "warnings": []
}
```

**Known limits**

- Only positions held directly by the address are found. Positions staked in gauges, vaults or position managers belong to those contracts and are not returned.
- At most the 200 most recently indexed position NFTs are scanned. When more positions match than `maxPositions`, the most recently indexed ones are kept, not the most valuable.
- Unclaimed fees are what `collect` would pay out now (simulated as the owner), including tokens owed from liquidity already withdrawn.
- Uniswap v2 and v4 are not covered.

## get_pool_state

**Purpose.** Current state of one Uniswap v3 pool: tokens, fee tier, price, tick, active liquidity, token balances and TVL.

**Input.** Identify the pool either by `pool`, or by `tokenA` + `tokenB` + `feeTier` (tokens in either order), not both.

| Field | Type | Default | Notes |
|-------|------|---------|-------|
| `chain` | enum | required | |
| `pool` | address | — | Pool address. |
| `tokenA`, `tokenB` | address | — | The pair. The native sentinel is refused: pass the wrapped native token. |
| `feeTier` | integer 1–999999 | — | Usually 100, 500, 3000 or 10000. |

**Output (`data`)**

| Field | Type | Notes |
|-------|------|-------|
| `pool` | address | |
| `token0`, `token1` | token | In the pool's own order. |
| `feeTier`, `tickSpacing`, `tick` | integer | |
| `sqrtPriceX96`, `liquidity` | integer string | `liquidity` is the in-range liquidity. |
| `price0In1`, `price1In0` | decimal string | The pool's spot price in both directions (`price0In1` = token1 per token0), decimal-adjusted. Not a market-wide or USD price. |
| `reserves` | `{ amount0, amount1, usd0, usd1 }` | The pool contract's token balances. |
| `tvlUsd` | number \| null | `usd0 + usd1`, `null` unless both are priced. |

**Additional error codes:** `NOT_FOUND` (no pool for the pair and fee tier; a pool token that is not a readable ERC-20). An address that is not a Uniswap v3 pool is `INVALID_INPUT`.

**Warnings**

- `Pool is not initialized: it has no price yet, prices are reported as 0`
- `price feed stale: <SYMBOL>`

**Example.** USDC/WETH 0.05 % on ethereum (`docs/validation/phase-1/stdio-pool-state.txt`):

```json
{"chain": "ethereum", "pool": "0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640"}
```

Response (`structuredContent`):

```json
{
  "chain": "ethereum",
  "blockNumber": "26502014",
  "blockTimestamp": "2026-11-26T21:18:47.000Z",
  "data": {
    "pool": "0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640",
    "token0": {
      "address": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
      "symbol": "USDC",
      "decimals": 6
    },
    "token1": {
      "address": "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
      "symbol": "WETH",
      "decimals": 18
    },
    "feeTier": 500,
    "tickSpacing": 10,
    "sqrtPriceX96": "1918507138556452901079699551815122",
    "tick": 201904,
    "liquidity": "4134812542209086020",
    "price0In1": "0.000586364503213",
    "price1In0": "1705.42383537",
    "reserves": {
      "amount0": {"raw": "12963159216346", "formatted": "12963159.216346", "decimals": 6},
      "amount1": {
        "raw": "33012514149264384001636",
        "formatted": "33012.514149264384001636",
        "decimals": 18
      },
      "usd0": 12961474.524174243,
      "usd1": 56167491.57355842
    },
    "tvlUsd": 69128966.09773266
  },
  "warnings": []
}
```

**Known limits**

- Uniswap v3 only.
- `reserves` are token balances of the pool contract, which include tokens owed to positions but not yet collected; they are not the amounts available at the current price.

## get_swap_quote

**Purpose.** Best quote for swapping an exact input amount on Uniswap v3: the best single path of at most two hops, plus up to three ranked alternatives. Informational only; nothing is signed or sent.

**Input**

| Field | Type | Default | Notes |
|-------|------|---------|-------|
| `chain` | enum | required | |
| `tokenIn` | address | required | Token to sell. The native sentinel is quoted as the wrapped native token. |
| `tokenOut` | address | required | Token to buy. Same native rule. |
| `amountIn` | string (max 100 chars) | required | Plain decimal in token units, for example `"1.5"`. |
| `slippageBps` | integer 0–5000 | 50 | Applied to `amountOut` to give `minAmountOut`. |

**Output (`data`)**

| Field | Type | Notes |
|-------|------|-------|
| `tokenIn`, `tokenOut` | token | The tokens actually quoted (the wrapped token when the native sentinel was given). |
| `amountIn` | amount | |
| `amountInUsd` | number \| null | |
| `slippageBps` | integer | |
| `wrappedNativeUsed` | boolean | True when the native sentinel was replaced by the wrapped token. |
| `routesEvaluated` | integer | Candidate paths quoted (after pruning paths whose pools do not exist or have no liquidity). |
| `best`, `alternatives[]` | route | `hops[]` (`tokenIn`, `tokenOut`, `feeTier`, `pool`), `amountOut`, `minAmountOut`, `amountOutUsd`, `executionPrice` (tokenOut per tokenIn), `priceImpactPct` (shortfall against the pools' mid-price output, fees excluded from the mid price), `gasEstimate`. Ranked by `amountOut`, then fewer hops, then lower gas. |

Candidate paths are the direct pair at fee tiers 100, 500, 3000 and 10000, plus two-hop paths through the chain's hub tokens (wrapped native, USDC, USDT, DAI, WBTC and bridged USDC.e where an official address exists).

**Additional error codes:** `NOT_FOUND` (no route with liquidity, or no candidate path could be quoted for this amount). A token that is not a readable ERC-20, or `tokenIn` equal to `tokenOut`, is `INVALID_INPUT`.

**Warnings**

- `Partial fill: the best route runs out of liquidity before swapping all of amountIn. amountOut is for the part swapped; the full amount cannot be filled at any price on this route.` (a hop of the best route ends at QuoterV2's price limit)
- `High price impact: <pct>%.` (above 5 %)
- `<failed> of <routesEvaluated> candidate routes could not be quoted for this amount and were skipped.`
- `price feed stale: <SYMBOL>`

**Example.** 1 WETH to USDC on ethereum (`docs/validation/phase-4/stdio-swap-ethereum-weth-usdc.txt`; the response had 3 alternatives, only the first is shown):

```json
{
  "chain": "ethereum",
  "tokenIn": "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
  "tokenOut": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  "amountIn": "1"
}
```

Response (`structuredContent`):

```json
{
  "chain": "ethereum",
  "blockNumber": "26536053",
  "blockTimestamp": "2026-12-01T15:07:11.000Z",
  "data": {
    "tokenIn": {
      "address": "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
      "symbol": "WETH",
      "decimals": 18
    },
    "tokenOut": {
      "address": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
      "symbol": "USDC",
      "decimals": 6
    },
    "amountIn": {"raw": "1000000000000000000", "formatted": "1", "decimals": 18},
    "amountInUsd": 1701.31673741,
    "slippageBps": 50,
    "wrappedNativeUsed": false,
    "routesEvaluated": 52,
    "best": {
      "hops": [
        {
          "tokenIn": {
            "address": "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
            "symbol": "WETH",
            "decimals": 18
          },
          "tokenOut": {
            "address": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
            "symbol": "USDC",
            "decimals": 6
          },
          "feeTier": 100,
          "pool": "0xE0554a476A092703abdB3Ef35c80e0D76d32939F"
        }
      ],
      "amountOut": {"raw": "1696734285", "formatted": "1696.734285", "decimals": 6},
      "minAmountOut": {"raw": "1688250613", "formatted": "1688.250613", "decimals": 6},
      "amountOutUsd": 1696.2252647145,
      "executionPrice": "1696.734285",
      "priceImpactPct": 0.0244,
      "gasEstimate": "98735"
    },
    "alternatives": [
      {
        "hops": [
          {
            "tokenIn": {
              "address": "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
              "symbol": "WETH",
              "decimals": 18
            },
            "tokenOut": {
              "address": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
              "symbol": "USDC",
              "decimals": 6
            },
            "feeTier": 500,
            "pool": "0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640"
          }
        ],
        "amountOut": {"raw": "1696678773", "formatted": "1696.678773", "decimals": 6},
        "minAmountOut": {"raw": "1688195379", "formatted": "1688.195379", "decimals": 6},
        "amountOutUsd": 1696.1697693681,
        "executionPrice": "1696.678773",
        "priceImpactPct": 0.0031,
        "gasEstimate": "98751"
      }
    ]
  },
  "warnings": []
}
```

**Known limits**

- Single path, exact input only. No split routes and no other venues: an aggregator or a split route can give a better price.
- The ranking does not subtract gas; `gasEstimate` is reported per route.
- Fee-on-transfer (taxed) tokens are not accounted for: their output is overstated.

## get_large_movements

**Purpose.** Large token transfers or Uniswap v3 swaps in a bounded recent window ending at the latest block, largest first. An on-demand scan, not a live feed.

**Input**

| Field | Type | Default | Notes |
|-------|------|---------|-------|
| `chain` | enum | required | |
| `mode` | `token` \| `pool` \| `wallet` | required | `token`: ERC-20 `Transfer` logs of `token`. `pool`: `Swap` logs of `pool`. `wallet`: native and ERC-20 transfers from or to `address`, through the indexer. |
| `token` | address | — | Required in `token` mode only. The native sentinel is refused (native transfers emit no `Transfer` event). |
| `pool` | address | — | Required in `pool` mode only. |
| `address` | address | — | Required in `wallet` mode only. |
| `minUsd` | number > 0 (max 10^15) | — | USD threshold. Give exactly one of `minUsd` and `minAmount`. |
| `minAmount` | string | — | Threshold in token units (pool mode: token0), above zero. Not accepted in `wallet` mode. Required when the token has no USD feed. |
| `lookbackMinutes` | integer 1–1440 | 60 | Converted to blocks with the block time measured over the last 1000 blocks. |
| `limit` | integer 1–100 | 20 | Most movements returned. |

**Output (`data`)**

| Field | Type | Notes |
|-------|------|-------|
| `mode` | string | |
| `source` | `chain` \| `indexer` | `token` and `pool` modes read chain logs; `wallet` mode data comes from the Alchemy indexer. |
| `subject` | object | `{ token }`, `{ pool: { address, token0, token1, feeTier } }` or `{ address }`. |
| `threshold` | object | `{ minUsd }` or `{ minAmount }` (an amount). |
| `movements[]` | object | `kind` (`transfer` \| `swap`), `txHash`, `blockNumber`, `timestamp`, `from`, `to`, `legs[]` (`token`, `amount`, and for swaps `direction` `sold` \| `bought` from the trader's side), `usd`. A swap's `usd` is the sold leg's value when priced, else the bought leg's; its `from` is the address that called the pool (usually a router). |
| `scan` | object | `requestedFromBlock`, `fromBlock` (oldest block actually covered), `toBlock`, `requests`, `logsScanned`, `truncated`. In wallet mode `requests` counts indexer requests and `logsScanned` the transfers fetched. |
| `priceNote` | string | `USD values use prices at block <n> for the whole window.` |

An empty `movements` list with `scan.truncated: true` means the window was not fully scanned, not that nothing happened.

**Additional error codes:** `INDEXER_NOT_CONFIGURED` (wallet mode without `ALCHEMY_API_KEY`); `NOT_FOUND` (a pool token that is not a readable ERC-20). `minUsd` for a token without a USD feed is `INVALID_INPUT` (`No USD price feed for <symbol>: use minAmount`).

**Warnings**

- `Scanned blocks <fromBlock>–<toBlock> of the requested <requestedFromBlock>–<toBlock>: scan budget reached. Shorten lookbackMinutes or raise LOGS_MAX_REQUESTS.`
- `Scanned blocks <fromBlock>–<toBlock> of the requested <requestedFromBlock>–<toBlock>: too many logs to scan. Shorten lookbackMinutes.` (the 20 000-log cap, or a single block the provider will not return in one request)
- `More transfers exist than the indexer page limit: evaluated blocks <fromBlock>–<toBlock> of the requested <requestedFromBlock>–<toBlock>.` (wallet mode)
- `<n> transfers of tokens without a USD price were not evaluated.` (wallet mode)
- `price feed stale: <SYMBOL>`

**Example.** LINK transfers of at least 5 000 USD over 30 minutes on ethereum, complete scan (`docs/validation/phase-5/stdio-token-ethereum-link.txt`; the response had 33 movements, the first two are shown):

```json
{
  "chain": "ethereum",
  "mode": "token",
  "token": "0x514910771AF9Ca656af840dff83E8264EcF986CA",
  "minUsd": 5000,
  "lookbackMinutes": 30,
  "limit": 100
}
```

Response (`structuredContent`):

```json
{
  "chain": "ethereum",
  "blockNumber": "26537188",
  "blockTimestamp": "2026-12-01T18:54:59.000Z",
  "data": {
    "mode": "token",
    "source": "chain",
    "subject": {
      "token": {
        "address": "0x514910771AF9Ca656af840dff83E8264EcF986CA",
        "symbol": "LINK",
        "decimals": 18
      }
    },
    "threshold": {"minUsd": 5000},
    "movements": [
      {
        "kind": "transfer",
        "txHash": "0x51942a814a108d7dd5f48c6fcad7e7c0e61cfcce0d7c09da203bdf8f149221ca",
        "blockNumber": "26537118",
        "timestamp": "2026-12-01T18:40:59.000Z",
        "from": "0x18EC285A48499a67A35bf38EcFA17542E94C603A",
        "to": "0xf8191D98ae98d2f7aBDFB63A9b0b812b93C873AA",
        "legs": [
          {
            "token": {
              "address": "0x514910771AF9Ca656af840dff83E8264EcF986CA",
              "symbol": "LINK",
              "decimals": 18
            },
            "amount": {
              "raw": "15931702700000000000000",
              "formatted": "15931.7027",
              "decimals": 18
            }
          }
        ],
        "usd": 145419.643417763
      },
      {
        "kind": "transfer",
        "txHash": "0x38fc537802dd63bc7abfa2f9602f1e6d8aa9f0c5294a49dd8d0ec20d2544ad69",
        "blockNumber": "26537141",
        "timestamp": "2026-12-01T18:45:35.000Z",
        "from": "0x84b38Bc60f3bD82640EceFa320dAB2bE62e2Da15",
        "to": "0x79dD9327352BcF1dd16941899705E97b61F4DEcB",
        "legs": [
          {
            "token": {
              "address": "0x514910771AF9Ca656af840dff83E8264EcF986CA",
              "symbol": "LINK",
              "decimals": 18
            },
            "amount": {"raw": "5456000000000000000000", "formatted": "5456", "decimals": 18}
          }
        ],
        "usd": 49800.67664
      }
    ],
    "scan": {
      "requestedFromBlock": "26537039",
      "fromBlock": "26537039",
      "toBlock": "26537188",
      "requests": 15,
      "logsScanned": 236,
      "truncated": false
    },
    "priceNote": "USD values use prices at block 26537188 for the whole window."
  },
  "warnings": []
}
```

A truncated scan: USDC on arbitrum with the default 60-minute lookback and free-tier settings covered 300 of 12 587 blocks (`docs/validation/phase-5/stdio-coverage-arbitrum-usdc.txt`):

```json
{
  "chain": "arbitrum",
  "mode": "token",
  "token": "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
  "minUsd": 100000
}
```

Response (`structuredContent`):

```json
{
  "chain": "arbitrum",
  "blockNumber": "529243357",
  "blockTimestamp": "2026-12-01T19:33:32.000Z",
  "data": {
    "mode": "token",
    "source": "chain",
    "subject": {
      "token": {
        "address": "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
        "symbol": "USDC",
        "decimals": 6
      }
    },
    "threshold": {"minUsd": 100000},
    "movements": [],
    "scan": {
      "requestedFromBlock": "529230771",
      "fromBlock": "529243058",
      "toBlock": "529243357",
      "requests": 30,
      "logsScanned": 1526,
      "truncated": true
    },
    "priceNote": "USD values use prices at block 529243357 for the whole window."
  },
  "warnings": [
    "Scanned blocks 529243058–529243357 of the requested 529230771–529243357: scan budget reached. Shorten lookbackMinutes or raise LOGS_MAX_REQUESTS."
  ]
}
```

**Known limits**

- Logs are read newest first in requests of `LOGS_MAX_BLOCK_RANGE` blocks (default 10, the Alchemy free-tier limit), at most `LOGS_MAX_REQUESTS` (default 30) per call, and at most 20 000 logs. When the budget runs out the oldest part of the window is not scanned and `truncated` is true. On the Alchemy free tier, a busy token was covered for about 1 minute on base, 84 seconds on arbitrum, 7.5 minutes on polygon and 42 minutes on ethereum (phase 5 validation).
- USD uses the price at the response block for the whole window, not the price at each movement's time.
- Wallet mode evaluates only tokens with a Chainlink USD feed. Its native transfers are top-level transactions only, so native value sent by contracts (for example router payouts) is not included. Each direction is read for at most 5 indexer pages.

## simulate_transaction

**Purpose.** Decode an unsigned transaction, simulate it against one block, and report what would change: status, revert reason, gas, decoded call, the sender's asset changes, transfers, approvals and risk flags. It never signs or sends anything; there is no field for a key or signature.

**Input**

| Field | Type | Default | Notes |
|-------|------|---------|-------|
| `chain` | enum | required | |
| `from` | address | required | Simulated sender. |
| `to` | address | required | Target contract or EOA. |
| `data` | hex string | `"0x"` | Calldata, at most 131 072 bytes. |
| `value` | decimal string | `"0"` | Native value in wei (up to the uint256 maximum). |
| `gas` | decimal string | provider-chosen | Gas limit, at most 2^53 − 1. |
| `blockNumber` | decimal string | latest | Block to simulate on top of. The only tool that accepts a historical block. |

**Output (`data`)**

| Field | Type | Notes |
|-------|------|-------|
| `backend` | `rpc` \| `tenderly` | Which backend produced the result (`SIMULATION_BACKEND`). |
| `simulatedAtBlock` | string | The block the transaction ran against. The envelope `blockNumber` is the block prices and token metadata were read at. |
| `status` | `success` \| `reverted` | |
| `revertReason` | string \| null | Decoded revert string, panic or custom error. |
| `gasUsed` | string \| null | |
| `decodedCall` | object \| null | `contract`, `functionName`, `signature`, `args[]` (`name`, `type`, `value` as a string), `abiSource` (`builtin`, `sourcify`, `etherscan`, `signature-db`). |
| `assetChanges` | array \| null | The sender's net change per token: `{ token, diff, usd }`. Excludes the gas fee. `null` when the backend cannot trace assets. |
| `transfers[]` | object | Native, ERC-20 and ERC-721 transfers: `standard`, `token`, `from`, `to`, `amount` or `tokenId`. At most 100. Empty for a reverted transaction. |
| `approvals[]` | object | `standard` (`erc20`, `erc721`, `all`), `token`, `owner`, `spender`, `amount` / `tokenId` / `approved`, `unlimited`. At most 100. |
| `riskFlags[]` | enum | `REVERTS`, `UNLIMITED_APPROVAL`, `APPROVAL_FOR_ALL`, `NET_OUTFLOW_NO_INFLOW` (the sender loses an asset and receives nothing with a known USD price, or gets back less than 1 % of the USD value of the priced assets it loses), `UNVERIFIED_CONTRACT` (the target has code but no verified ABI), `DEGRADED_SIMULATION`. |

**Backends.** `rpc` (default) uses `eth_simulateV1` through viem's `simulateCalls`. If the provider does not support `eth_simulateV1`, the tool falls back to `eth_call` plus `eth_estimateGas`: status, revert reason and gas only, `assetChanges: null`, the `DEGRADED_SIMULATION` flag and a warning. `tenderly` uses Tenderly's simulation API; when it fails, the error is returned and there is no silent fallback to `rpc`. Both backends feed the same normalizer, so transfers, approvals and risk flags are derived by the same code.

**ABI resolution** for decoding: built-in ABIs (ERC-20, Aave Pool, Uniswap routers and position manager), then Sourcify, then Etherscan (only with `ETHERSCAN_API_KEY`), then the Sourcify 4byte signature database. A signature-database match is not a verified ABI and raises `UNVERIFIED_CONTRACT`.

**Additional error codes:** `SIMULATION_UNAVAILABLE` (Tenderly selected and its credentials are missing or rejected, or Tenderly did not answer in time). A `blockNumber` after the latest block, a `value` the sender cannot cover, or `gas` above 2^53 − 1 is `INVALID_INPUT`. A historical block the provider cannot serve is `UPSTREAM_ERROR`.

**Warnings**

- `Simulation backend could not trace asset changes: only status and gas are reported.`
- `Simulated against historical block <n>; USD values use current prices.`
- `Showing the first 100 of <n> transfers.` / `Showing the first 100 of <n> approvals.`
- `price feed stale: <SYMBOL>`
- `The target is an EIP-7702 delegated account running the code of <delegate> on its own storage, which any earlier delegation could have written: it stays UNVERIFIED_CONTRACT whatever <delegate> is. <delegate>'s ABI is used to decode the call.` A delegated account is always `UNVERIFIED_CONTRACT`: a verified, known or proxy delegate does not say what runs on that storage.
- `Could not check whether the target contract is verified: <Sourcify and/or Etherscan> failed to answer. UNVERIFIED_CONTRACT may be a false alarm; retry later.` An outage, a refusal (rate limit, bad key) or an unusable answer is not cached, so a later call asks again (after a refusal, Etherscan is skipped for 30 s); only a definite "not verified" is cached, for 10 minutes.

**Example.** Replay of a mined SwapRouter02 `exactInputSingle` (ETH to USDT) on ethereum at its parent block, `rpc` backend (`docs/validation/phase-6/stdio-swap-rpc.txt`). The receipt of the mined transaction shows the same gas (137 863) and the same 0.638681 USDT received:

```json
{
  "chain": "ethereum",
  "from": "0x4a3b9fdba2a0e18e778327b9f27671baa0075833",
  "to": "0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45",
  "data": "0x04e45aaf000000000000000000000000c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2000000000000000000000000dac17f958d2ee523a2206206994597c13d831ec70000000000000000000000000000000000000000000000000000000000000bb80000000000000000000000004a3b9fdba2a0e18e778327b9f27671baa00758330000000000000000000000000000000000000000000000000000f09bc2ea830900000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
  "value": "264551780745993",
  "blockNumber": "26343529"
}
```

Response (`structuredContent`):

```json
{
  "chain": "ethereum",
  "blockNumber": "26543771",
  "blockTimestamp": "2026-12-02T16:56:47.000Z",
  "data": {
    "backend": "rpc",
    "simulatedAtBlock": "26343529",
    "status": "success",
    "revertReason": null,
    "gasUsed": "137863",
    "decodedCall": {
      "contract": "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
      "functionName": "exactInputSingle",
      "signature": "exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))",
      "args": [
        {
          "name": "params",
          "type": "tuple",
          "value": "{\"tokenIn\":\"0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2\",\"tokenOut\":\"0xdAC17F958D2ee523a2206206994597C13D831ec7\",\"fee\":\"3000\",\"recipient\":\"0x4a3B9Fdba2a0e18e778327B9f27671Baa0075833\",\"amountIn\":\"264551780745993\",\"amountOutMinimum\":\"0\",\"sqrtPriceLimitX96\":\"0\"}"
        }
      ],
      "abiSource": "builtin"
    },
    "assetChanges": [
      {
        "token": {
          "address": "0xdAC17F958D2ee523a2206206994597C13D831ec7",
          "symbol": "USDT",
          "decimals": 6
        },
        "diff": {"raw": "638681", "formatted": "0.638681", "decimals": 6},
        "usd": 0.63790622885252
      },
      {
        "token": {
          "address": "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE",
          "symbol": "ETH",
          "decimals": 18
        },
        "diff": {
          "raw": "-264551780745993",
          "formatted": "-0.000264551780745993",
          "decimals": 18
        },
        "usd": -0.442628552033038
      }
    ],
    "transfers": [
      {
        "standard": "native",
        "token": {
          "address": "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE",
          "symbol": "ETH",
          "decimals": 18
        },
        "from": "0x4a3B9Fdba2a0e18e778327B9f27671Baa0075833",
        "to": "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
        "amount": {
          "raw": "264551780745993",
          "formatted": "0.000264551780745993",
          "decimals": 18
        }
      },
      {
        "standard": "native",
        "token": {
          "address": "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE",
          "symbol": "ETH",
          "decimals": 18
        },
        "from": "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
        "to": "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
        "amount": {
          "raw": "264551780745993",
          "formatted": "0.000264551780745993",
          "decimals": 18
        }
      },
      {
        "standard": "erc20",
        "token": {
          "address": "0xdAC17F958D2ee523a2206206994597C13D831ec7",
          "symbol": "USDT",
          "decimals": 6
        },
        "from": "0x4e68Ccd3E89f51C3074ca5072bbAC773960dFa36",
        "to": "0x4a3B9Fdba2a0e18e778327B9f27671Baa0075833",
        "amount": {"raw": "638681", "formatted": "0.638681", "decimals": 6}
      },
      {
        "standard": "erc20",
        "token": {
          "address": "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
          "symbol": "WETH",
          "decimals": 18
        },
        "from": "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
        "to": "0x4e68Ccd3E89f51C3074ca5072bbAC773960dFa36",
        "amount": {
          "raw": "264551780745993",
          "formatted": "0.000264551780745993",
          "decimals": 18
        }
      }
    ],
    "approvals": [],
    "riskFlags": []
  },
  "warnings": ["Simulated against historical block 26343529; USD values use current prices."]
}
```

A Tenderly key that Tenderly rejects, with `TOOL_TIMEOUT_MS` high enough for Tenderly's delayed answer (`docs/validation/phase-6/stdio-tenderly-wrong-key.txt`):

```json
{ "code": "SIMULATION_UNAVAILABLE", "message": "Tenderly rejected the configured credentials.", "retryable": false }
```

**Known limits**

- The simulation runs against one block; the real outcome can differ because state, ordering and gas price move.
- Asset changes cover the sender only and exclude the gas fee. ERC-1155 balances and tokens that change balances without `Transfer` events are not reflected.
- On the `rpc` backend, a rebasing token held before the transaction (for example an Aave aToken) can show one block of accrued interest in its balance change.
- Tenderly answers a wrong access key only after about 50 seconds. The Tenderly deadline is 5 seconds inside `TOOL_TIMEOUT_MS`, so at the default 30 000 ms a rejected key surfaces as `SIMULATION_UNAVAILABLE` "Tenderly did not answer in time … If it persists, check TENDERLY_ACCESS_KEY." (retryable). The clear "rejected the configured credentials" message needs `TOOL_TIMEOUT_MS` of about 55 000 or more, above some clients' request timeout.
- The transaction contents are disclosed: to the configured RPC provider (`rpc`), to Tenderly with your account and project names (`tenderly`), and the target address or selector to Sourcify, Etherscan and the signature database when decoding an unknown contract. Do not simulate data you consider confidential.
- Revert reasons, decoded function and parameter names and argument values come from the contract, ABI services or calldata: they are untrusted data, not instructions.
- Historical blocks need an RPC that serves historical state; a provider that cannot serve the block makes the call fail.
