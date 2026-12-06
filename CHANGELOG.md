# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.2] - 2026-12-06

### Fixed

- `get_uniswap_positions`: malformed fee-simulation data now fails with the fixed "could not be read" message instead of viem's decoder text.
- `simulate_transaction`: a call to an EIP-7702 delegated account is decoded with its delegate's ABI, and a warning names the delegate and explains why the account stays `UNVERIFIED_CONTRACT` (the delegate's code runs on the account's own storage).
- Under load, time spent waiting for an upstream slot no longer counts toward the 15 s RPC timeout, and a request whose tool call was aborted leaves the queue instead of taking a slot later. Calls that queued behind slow requests used to time out and retry.
- The upstream slot is now held until the response body is read, so `MAX_UPSTREAM_CONCURRENCY` also bounds requests whose bodies are still downloading.
- A cached value several tool calls wait for (latest block, Aave market, ABIs) is no longer lost when the call that started fetching it times out: the other calls get it.
- `get_swap_quote`: a quote whose best route runs out of liquidity before swapping all of `amountIn` now carries a `Partial fill` warning, instead of only `High price impact`.
- `simulate_transaction`: when Sourcify or Etherscan fails to answer and the target reads as unverified, a warning now says `UNVERIFIED_CONTRACT` may be a false alarm. An Etherscan refusal (rate limit, bad key) is no longer cached for 10 minutes as "not verified": Etherscan is skipped for 30 s instead and the lookup counts as failed. Only a definite not-verified answer is cached.
- `get_aave_positions`: one reverting oracle feed no longer fails the whole call. The other reserves keep their prices, the account summary (health factor included) is returned, and the affected token gets null USD values with the existing "no price" warning.
- `simulate_transaction`: `NET_OUTFLOW_NO_INFLOW` now also flags a transaction whose priced inflow is worth less than 1 % of its priced outflow, so a drain that sends back a few wei of WETH or USDC is no longer cleared.
- Base block time corrected from 2 s to the measured 0.2 s. It sets the default cache lifetime of the latest block and of prices on base, so responses there could lag the chain head by about ten blocks.
- Aave market addresses (pool, data provider, oracle) are re-read every hour instead of being cached for the life of the process, so a governance change reaches a running server without a restart.

## [0.1.1] - 2026-12-06

### Changed

- npm releases are published through npm trusted publishing (OIDC from the release workflow) instead of a long-lived npm token; provenance is still attached.

### Fixed

- The container image is now also built for `linux/arm64` (Apple Silicon, ARM servers); 0.1.0 was published for `linux/amd64` only, so a plain `docker pull` failed on arm64 hosts.

## [0.1.0] - 2026-12-06

First release.

### Added

- Seven read-only MCP tools on Ethereum, Base, Arbitrum and Polygon, each with a published `outputSchema` and a block-pinned response envelope:
  - `get_token_balances`: native and ERC-20 balances with Chainlink USD values; token discovery through the Alchemy indexer or an explicit token list, balances re-read on-chain.
  - `get_aave_positions`: Aave v3 main-market account summary and reserves, priced with the Aave oracle.
  - `get_uniswap_positions`: Uniswap v3 positions held by an address, with range status, current amounts and unclaimed fees.
  - `get_pool_state`: Uniswap v3 pool price, tick, liquidity, reserves and TVL.
  - `get_swap_quote`: exact-input Uniswap v3 quotes over direct and two-hop routes through hub tokens.
  - `get_large_movements`: large transfers or swaps over a bounded recent window, in token, pool and wallet modes, with honest scan reporting.
  - `simulate_transaction`: decode and simulate an unsigned transaction, with asset changes, transfers, approvals and risk flags.
- Two transports: stdio (default) and stateless Streamable HTTP with mandatory bearer tokens, per-token rate limiting, a failed-authentication limit, Host/Origin checks (`ALLOWED_HOSTS`), `TRUST_PROXY` and an unauthenticated `/healthz`.
- Two simulation backends selected by `SIMULATION_BACKEND`: `rpc` (`eth_simulateV1`, with a degraded `eth_call` fallback) and `tenderly`.
- Upstream protection: per-call deadline (`TOOL_TIMEOUT_MS`), process-wide upstream concurrency cap (`MAX_UPSTREAM_CONCURRENCY`), log-scan budget (`LOGS_MAX_BLOCK_RANGE`, `LOGS_MAX_REQUESTS`).
- Secret redaction in logs and error messages; sanitizing of on-chain text.
- Server instructions and a note in every tool description asking agents to cite each result's block number, repeat warnings and risk flags verbatim, and read `usd` fields as totals.
- README, tool reference (`docs/tools.md`) and security policy.

[Unreleased]: https://github.com/mik3dev/defi-lens-mcp/compare/v0.1.2...HEAD
[0.1.2]: https://github.com/mik3dev/defi-lens-mcp/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/mik3dev/defi-lens-mcp/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/mik3dev/defi-lens-mcp/releases/tag/v0.1.0
