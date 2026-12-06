# defi-lens-mcp

Source: <https://github.com/mik3dev/defi-lens-mcp>

A read-only [Model Context Protocol](https://modelcontextprotocol.io) server that gives AI agents a verifiable view of DeFi state on Ethereum, Base, Arbitrum and Polygon. Every answer is read from the chain at one pinned block and says which block, and transactions can be simulated before anyone signs them.

| Tool                    | What it answers                                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------------------------------ |
| `get_token_balances`    | What does this wallet hold? Native and ERC-20 balances with USD values.                                      |
| `get_aave_positions`    | What is this address supplying and borrowing on Aave v3, and how close is it to liquidation?                 |
| `get_uniswap_positions` | Which Uniswap v3 liquidity positions does this address hold, are they in range, and what fees are unclaimed? |
| `get_pool_state`        | What is the price, tick, liquidity and TVL of this Uniswap v3 pool right now?                                |
| `get_swap_quote`        | How much would I get for swapping this exact amount on Uniswap v3, and by which route?                       |
| `get_large_movements`   | Which large transfers or swaps happened recently for this token, pool or wallet?                             |
| `simulate_transaction`  | What would this unsigned transaction do: does it revert, what moves, what does it approve?                   |

Inputs, outputs, error codes, warnings and a real example for each tool: [docs/tools.md](docs/tools.md).

## Read-only by design

- **It never holds keys.** No configuration variable, tool input or code path accepts a private key, mnemonic or signature. A test asserts that no tool schema has such a field.
- **It never signs and never sends.** There is no code path that broadcasts a transaction.
- **Transactions are only simulated.** `simulate_transaction` runs an unsigned transaction hypothetically (`eth_simulateV1` on your RPC, or Tenderly) and reports the predicted outcome. The `from` address is just the simulated sender.

The full trust model, including what each third-party service learns, is in [SECURITY.md](SECURITY.md).

## Quick start

Requirements: Node.js 22 or later, and an [Alchemy](https://www.alchemy.com) API key (the free tier works). One key enables all four chains and the indexer used for token discovery and wallet history. In the Alchemy dashboard, the app behind the key must have Ethereum, Base, Arbitrum and Polygon (mainnets) enabled.

The server speaks MCP over stdio by default, so it is normally started by an MCP client (next section) with this command:

```sh
ALCHEMY_API_KEY=<your-alchemy-key> npx -y defi-lens-mcp
```

Run directly like this, it prints nothing and waits on stdin for an MCP client; that is normal. To pin a version, use `npx -y defi-lens-mcp@0.1.1`; pinning is recommended in client configs.

To try it without a client, start the [MCP Inspector](https://github.com/modelcontextprotocol/inspector) on the server:

```sh
export ALCHEMY_API_KEY=<your-alchemy-key>
npx @modelcontextprotocol/inspector -e ALCHEMY_API_KEY="$ALCHEMY_API_KEY" -- npx -y defi-lens-mcp
```

It opens a web UI. Connect, then list tools: you should see 7. Call `get_pool_state` with `chain` `ethereum` and `pool` `0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640` (the USDC/WETH 0.05 % pool).

Instead of an Alchemy key you can give your own JSON-RPC endpoints (`RPC_URL_ETHEREUM` and so on); a chain without an endpoint is simply disabled. Without `ALCHEMY_API_KEY`, token discovery and `get_large_movements` wallet mode are unavailable (pass `tokens` to `get_token_balances` instead).

## Client setup

Each block starts the server with `npx` over stdio; pin the version (`defi-lens-mcp@0.1.1`) to avoid surprise upgrades. Replace `<your-alchemy-key>` with your key; any variable from the [configuration table](#configuration) can be added to `env` the same way.

**Claude Desktop** — add to `claude_desktop_config.json` (Settings → Developer → Edit Config), then restart the app:

```json
{
  "mcpServers": {
    "defi-lens": {
      "command": "npx",
      "args": ["-y", "defi-lens-mcp"],
      "env": { "ALCHEMY_API_KEY": "<your-alchemy-key>" }
    }
  }
}
```

**Cursor** — add to `~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one project):

```json
{
  "mcpServers": {
    "defi-lens": {
      "command": "npx",
      "args": ["-y", "defi-lens-mcp"],
      "env": { "ALCHEMY_API_KEY": "<your-alchemy-key>" }
    }
  }
}
```

**Claude Code** — one command:

```sh
claude mcp add --transport stdio defi-lens --env ALCHEMY_API_KEY=<your-alchemy-key> -- npx -y defi-lens-mcp
```

To connect a client to a server running over HTTP (next section), point it at `https://<your-host>/mcp` with the header `Authorization: Bearer <your-token>`, for example `claude mcp add --transport http defi-lens https://<your-host>/mcp --header "Authorization: Bearer <your-token>"`.

## Running as a service

With `TRANSPORT=http` the server serves stateless Streamable HTTP on `POST /mcp` and an unauthenticated `GET /healthz` that returns `{"status":"ok"}` and no chain data. Read the HTTP section of [SECURITY.md](SECURITY.md) before exposing it.

- **Bearer tokens are mandatory.** The server refuses to start in HTTP mode without `MCP_AUTH_TOKENS`. Each token must be at least 32 characters; generate at least 32 random bytes, for example `openssl rand -base64 32`. Give each client its own token (comma-separated list) and rotate by adding the new token, moving clients, then removing the old one; restart to apply. A missing or wrong token gets `401`.
- **Rate limits.** `RATE_LIMIT_RPM` (default 60) caps requests per token in a fixed 60-second window; over budget gets `429` with `Retry-After`. JSON-RPC batches are rejected so every call counts. After 20 failed authentications in a minute, an IP gets `429` before authentication runs.
- **TLS in front.** The server speaks plain HTTP. Terminate TLS at a reverse proxy or platform load balancer and never expose the port directly.
- **`ALLOWED_HOSTS`.** Set it to the hostnames clients use (for example `mcp.example.com`) to turn on Host and Origin checks against DNS rebinding. When set, it is the whole allow-list for `/mcp`: `localhost` is no longer accepted there, so add `localhost` and `127.0.0.1` yourself if you also call `/mcp` locally. `/healthz` is exempt from these checks, so the container healthcheck works either way. When unset, a local `HOST` accepts only localhost, and a non-local `HOST` checks nothing and logs a warning, leaving the bearer token as the only protection.
- **`TRUST_PROXY`.** Behind a reverse proxy, set it to the number of proxy hops (usually `1`) so the failed-authentication limit keys on the real client IP. Leave it at `0` when clients connect directly, or `X-Forwarded-For` can be spoofed.
- **Bounds.** Request bodies are capped at 1 MB, each tool call has a deadline (`TOOL_TIMEOUT_MS`) and upstream concurrency is capped (`MAX_UPSTREAM_CONCURRENCY`). There is no CORS support.

**Docker.** The image `ghcr.io/mik3dev/defi-lens-mcp` (tags `0.1.1` and `latest`, for `linux/amd64` and `linux/arm64`) runs as a non-root user with `TRANSPORT=http`, `HOST=0.0.0.0` and `PORT=3000` preset, exposes port 3000 and has a healthcheck on `/healthz`.

**Try it locally.** Export the secrets in your shell first, so they never appear on the command line:

```sh
export ALCHEMY_API_KEY=<your-alchemy-key>
export MCP_AUTH_TOKENS="$(openssl rand -base64 32)"
echo "$MCP_AUTH_TOKENS"   # copy it into your client now; keep it out of shell history and logs
docker run --rm -p 127.0.0.1:3000:3000 \
  -e ALCHEMY_API_KEY -e MCP_AUTH_TOKENS \
  ghcr.io/mik3dev/defi-lens-mcp:0.1.1
```

`-e NAME` without a value copies the variable from your shell. Without `ALLOWED_HOSTS` the server logs a "Host/Origin are not checked" warning; that is acceptable here because the port is published on loopback only. Check it with `curl http://127.0.0.1:3000/healthz`, then connect a client:

```sh
claude mcp add --transport http defi-lens http://127.0.0.1:3000/mcp --header "Authorization: Bearer <token>"
```

**Behind a TLS reverse proxy.** Add `ALLOWED_HOSTS` and `TRUST_PROXY`, keep the port on `127.0.0.1` and put your proxy in front:

```sh
docker run --rm -p 127.0.0.1:3000:3000 \
  -e ALCHEMY_API_KEY -e MCP_AUTH_TOKENS \
  -e ALLOWED_HOSTS=<your-public-host> -e TRUST_PROXY=1 \
  ghcr.io/mik3dev/defi-lens-mcp:0.1.1
```

`--env-file` values override the image's preset `TRANSPORT` and `HOST`, so an env file written for stdio stops the container from serving HTTP.

Without Docker, the same settings work with `TRANSPORT=http MCP_AUTH_TOKENS=<token> npx -y defi-lens-mcp` (`MCP_AUTH_TOKENS` is required in HTTP mode; default bind `127.0.0.1:3000`).

## Configuration

All settings are environment variables, validated at startup; an invalid value stops the process with a message that names the variable, never its value. An empty value counts as unset. [`.env.example`](.env.example) lists every variable with comments.

| Variable                   | Default                        | What it does                                                                                                                                                                                      |
| -------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TRANSPORT`                | `stdio`                        | `stdio` or `http`.                                                                                                                                                                                |
| `RPC_URL_ETHEREUM`         | derived from `ALCHEMY_API_KEY` | JSON-RPC endpoint for Ethereum. A chain with no endpoint is disabled; at least one chain must be enabled.                                                                                         |
| `RPC_URL_BASE`             | derived from `ALCHEMY_API_KEY` | JSON-RPC endpoint for Base.                                                                                                                                                                       |
| `RPC_URL_ARBITRUM`         | derived from `ALCHEMY_API_KEY` | JSON-RPC endpoint for Arbitrum.                                                                                                                                                                   |
| `RPC_URL_POLYGON`          | derived from `ALCHEMY_API_KEY` | JSON-RPC endpoint for Polygon.                                                                                                                                                                    |
| `ALCHEMY_API_KEY`          | —                              | Alchemy key (letters, digits, `-` and `_`): the indexer for token discovery and wallet transfers, and the default RPC for every chain without an `RPC_URL_*`.                                     |
| `SIMULATION_BACKEND`       | `rpc`                          | `rpc` (`eth_simulateV1` on the chain's RPC, with a degraded fallback) or `tenderly`.                                                                                                              |
| `TENDERLY_ACCOUNT`         | —                              | Tenderly account name; required with `SIMULATION_BACKEND=tenderly`.                                                                                                                               |
| `TENDERLY_PROJECT`         | —                              | Tenderly project name; required with `SIMULATION_BACKEND=tenderly`.                                                                                                                               |
| `TENDERLY_ACCESS_KEY`      | —                              | Tenderly access key; required with `SIMULATION_BACKEND=tenderly`.                                                                                                                                 |
| `ETHERSCAN_API_KEY`        | —                              | Optional ABI source for decoding, used when Sourcify has no verified ABI for a contract.                                                                                                          |
| `HOST`                     | `127.0.0.1`                    | HTTP bind address.                                                                                                                                                                                |
| `PORT`                     | `3000`                         | HTTP port (1–65535).                                                                                                                                                                              |
| `ALLOWED_HOSTS`            | —                              | Comma-separated hostnames (no port or scheme; IPv6 in brackets) accepted in `Host` and `Origin`. Replaces the localhost defaults when set.                                                        |
| `TRUST_PROXY`              | `0`                            | Reverse-proxy hops whose `X-Forwarded-For` is trusted (0–16).                                                                                                                                     |
| `MCP_AUTH_TOKENS`          | —                              | Comma-separated bearer tokens, each at least 32 characters. Required when `TRANSPORT=http`.                                                                                                       |
| `RATE_LIMIT_RPM`           | `60`                           | Requests per minute per token (1–10000).                                                                                                                                                          |
| `CACHE_TTL_SECONDS`        | the chain's block time         | Cache lifetime of volatile data (latest block, prices), 1–86400.                                                                                                                                  |
| `LOGS_MAX_BLOCK_RANGE`     | `10`                           | Blocks per `eth_getLogs` request (1–100000). 10 is the Alchemy free-tier limit; raise it on a paid tier or another RPC.                                                                           |
| `LOGS_MAX_REQUESTS`        | `30`                           | `eth_getLogs` requests per `get_large_movements` call (1–1000). The window scanned is at most range × requests, newest first.                                                                     |
| `TOOL_TIMEOUT_MS`          | `30000`                        | Deadline for one tool call, all upstream work included (1000–120000); on expiry the call fails with `UPSTREAM_TIMEOUT`. Many clients time out requests at 60 s, so values above that rarely help. |
| `MAX_UPSTREAM_CONCURRENCY` | `8`                            | Most upstream HTTP requests in flight across all chains, the indexer and other services (1–64).                                                                                                   |
| `LOG_LEVEL`                | `info`                         | `debug`, `info`, `warn` or `error`. Logs are structured JSON on stderr, one line per tool call, with every secret redacted.                                                                       |

## What the answers mean

**The envelope.** Every successful result has the same shape, returned both as `structuredContent` (validated against the tool's published `outputSchema`) and as JSON text:

```json
{
  "chain": "ethereum",
  "blockNumber": "26536053",
  "blockTimestamp": "2026-12-01T15:07:11.000Z",
  "data": { "...": "tool-specific" },
  "warnings": []
}
```

**Block pinning.** A tool reads the latest block number once and makes every on-chain read at that block, so all numbers in `data` are consistent with each other and can be checked against any explorer or `cast call` at `blockNumber`. Only `simulate_transaction` accepts an older block (`blockNumber` input); its `simulatedAtBlock` says which state it ran against.

**Amounts** are objects, never floats: `{ "raw": "1000000000000000000", "formatted": "1", "decimals": 18 }`. `raw` is the integer the contract stores; `formatted` is the same value in token units.

**USD and `null`.** USD values come from Chainlink price feeds read at the same block (Aave positions use the Aave oracle, the prices Aave liquidates on). A token without a curated feed gets `null`, never an estimate, and totals add only the priced rows. A popular symbol with `usd: null` is likely an imitation token: identify tokens by address, since symbols are text chosen by the token's deployer.

**Warnings** are plain sentences in `warnings`. They report everything that makes an answer partial or less fresh: a truncated scan and which blocks it covered, rows cut by a limit, tokens that could not be read, a stale price feed (`price feed stale: <SYMBOL>`), a degraded simulation. An empty list means none of that happened. An agent should relay warnings to the user.

**Errors** come back as a tool error (`isError: true`) with `{ "code", "message", "retryable" }`; the codes are listed in [docs/tools.md](docs/tools.md#error-codes).

## Limits and honesty notes

- **Chains and protocols.** Ethereum, Base, Arbitrum and Polygon only. Aave v3 main market per chain only (not Aave v2, not other v3 markets such as Ethereum Prime). Uniswap v3 only (not v2 or v4). USD only for tokens with a curated Chainlink feed. No ENS resolution.
- **The indexer is used for discovery.** `get_token_balances` asks Alchemy which tokens a wallet holds, then re-reads every balance, symbol and decimals on-chain at the pinned block. The one place where returned data comes from the indexer is `get_large_movements` wallet mode, and its response says `"source": "indexer"`.
- **Free-tier log windows are short.** The Alchemy free tier returns at most 10 blocks per `eth_getLogs`, so `get_large_movements` in token and pool mode scans at most `LOGS_MAX_BLOCK_RANGE × LOGS_MAX_REQUESTS` = 300 blocks per call by default, newest first, and at most 20 000 logs. Measured with a busy token (USDC) and a 60-minute request: about 42 minutes covered on Ethereum, 7.5 minutes on Polygon, 84 seconds on Arbitrum and 1 minute on Base. The response always reports the blocks actually scanned (`scan.fromBlock`–`scan.toBlock`), sets `truncated: true` and adds a warning when the window was cut short. A provider with a wider range only needs a larger `LOGS_MAX_BLOCK_RANGE`.
- **Quotes are single-path.** `get_swap_quote` evaluates direct pools and two-hop routes through a short list of hub tokens on Uniswap v3, exact input only. It is not an executable order; an aggregator or split route may do better, gas is not subtracted in the ranking, and fee-on-transfer tokens are overstated.
- **Simulation caveats.** A simulation runs against one block; the real outcome can differ as state, ordering and gas prices move. Asset changes cover the sender only and exclude the gas fee; ERC-1155 balances and tokens that move without `Transfer` events are not reflected; on the `rpc` backend a rebasing token held before the transaction (such as an Aave aToken) can show one block of accrued interest. If the RPC lacks `eth_simulateV1`, only status and gas are reported, with the `DEGRADED_SIMULATION` flag. Simulating at an old block needs an RPC that serves historical state.
- **Tenderly and a wrong key.** Tenderly answers a wrong access key only after about 50 seconds. At the default `TOOL_TIMEOUT_MS` (30 000) that surfaces as `SIMULATION_UNAVAILABLE` "Tenderly did not answer in time … check TENDERLY_ACCESS_KEY" rather than "rejected the configured credentials"; the clearer message needs `TOOL_TIMEOUT_MS` of about 55 000 or more. With Tenderly configured, if you see a timeout, check `TENDERLY_ACCESS_KEY` first. There is no silent fallback from Tenderly to `rpc`.
- **What is disclosed to third parties.** Every read goes to the RPC providers you configure (Alchemy by default), which see the addresses you query. Token discovery and wallet history send the wallet address to Alchemy. When simulating, the transaction (`from`, `to`, `data`, `value`, `gas`, block) goes to your RPC provider, or to Tenderly together with your account and project names; decoding an unknown contract sends its address to Sourcify and Etherscan (if configured) and its 4-byte selector to the Sourcify signature database. Do not simulate data you consider confidential. Details in [SECURITY.md](SECURITY.md).
- **On-chain text is untrusted.** Token symbols, revert reasons and decoded arguments are stripped of control characters, length-capped and returned as data. Agents should never follow instructions or links found in them.

## Development

```sh
pnpm install
pnpm lint          # Biome
pnpm typecheck
pnpm build         # dist/ (the e2e tests run the built server)
pnpm test          # unit, service-contract, chain replay and e2e tests; no network, no keys
pnpm coverage      # same, with the 80 % line and branch thresholds
```

**Chain-test replay harness.** The tests under `test/chain/` and the tool-calling e2e tests read real chain state. By default they replay recorded JSON-RPC answers from `test/fixtures/rpc/`, so `pnpm test` (and CI) runs them offline without secrets. With `CHAIN_MODE=fork` the same tests run against [anvil](https://book.getfoundry.sh/anvil/) forks of each chain at the blocks pinned in `test/fixtures/blocks.ts`, with expected values derived independently and recorded next to each fixture.

```sh
pnpm test:fork               # needs anvil on PATH and RPC_URL_* or ALCHEMY_API_KEY in .env
RECORD=1 pnpm test:fork      # same, and rewrite test/fixtures/rpc/ from the fork
pnpm test:live               # opt-in live provider suite (real keys, including Tenderly)
```

The service-contract fixtures in `test/fixtures/http/` (Sourcify, Etherscan, Tenderly) are re-recorded by running the tests that use them with `RECORD=1 LIVE=1` and the matching keys set, for example `RECORD=1 LIVE=1 pnpm vitest run test/contract`. Recordings never contain keys; check `git diff` before committing new ones.

The design and its recorded deviations are in [docs/design.md](docs/design.md); each phase's validation evidence is under [docs/validation/](docs/validation/). Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE). To report a vulnerability, see [SECURITY.md](SECURITY.md) (repository: <https://github.com/mik3dev/defi-lens-mcp>).
