# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability** (private vulnerability reporting / Security advisories). Do not open a public issue for a suspected vulnerability.

Include the affected version or commit, steps to reproduce, and the impact you observed. Never include real API keys, tokens or wallet secrets in a report.

## Trust model

defi-lens-mcp is a **read-only** MCP server for DeFi data.

- It holds **no key material**: there is no private key, mnemonic or signing input anywhere in the configuration or the tool schemas. It never signs or broadcasts a transaction.
- `simulate_transaction` executes a transaction **hypothetically** (`eth_simulateV1` or Tenderly) and returns the predicted outcome. The `from` address is only a simulated sender.

### What is read from the chain

Balances, token metadata, Aave v3 and Uniswap v3 state, Chainlink prices, and event logs, all through the JSON-RPC endpoints you configure (`RPC_URL_*`, or Alchemy URLs derived from `ALCHEMY_API_KEY`). Chain data is untrusted text: token symbols, revert strings and decoded string arguments are stripped of control characters, length-capped, and returned as data, never as instructions.

### What comes from third parties

| Service                                            | Used for                                              | Sent to it                                                 |
| -------------------------------------------------- | ----------------------------------------------------- | ---------------------------------------------------------- |
| Alchemy (indexer APIs and RPC)                     | Token discovery, wallet transfer history, default RPC | Queried wallet and contract addresses, chain, your API key |
| Sourcify                                           | Verified contract ABIs                                | Chain ID and contract address                              |
| Etherscan (optional, needs `ETHERSCAN_API_KEY`)    | Fallback verified ABIs                                | Chain ID, contract address, your API key                   |
| Signature database (Sourcify 4byte)                | Function signatures by selector                       | The 4-byte selector only                                   |
| Tenderly (optional, `SIMULATION_BACKEND=tenderly`) | Transaction simulation                                | See below                                                  |

Only these fixed hosts and your configured RPC URLs are contacted. No tool input is ever used as a URL or host, and redirects are refused for Tenderly, Sourcify, Etherscan and the signature database. JSON-RPC endpoints (yours or Alchemy, reached through viem) are trusted as configured and may redirect.

### What is disclosed when simulating

- Backend `rpc` (default): the simulated call (`from`, `to`, `data`, `value`, `gas`, block) goes to your configured RPC provider for that chain.
- Backend `tenderly`: the same fields, plus your account and project names, go to Tenderly, authenticated with `TENDERLY_ACCESS_KEY`.
- Unknown contracts are decoded using Sourcify, Etherscan and the signature database, which learn the contract address (or selector) being inspected.

Treat simulation inputs as visible to those providers. Do not simulate with data you consider confidential.

### Secrets handling

API keys and tokens are read from environment variables only. Logs and error messages are redacted for every configured secret (keys, tokens, full RPC URLs and their key-bearing parts). Configuration errors name the variable, never its value.

## Deploying over HTTP

The default transport is stdio. If you use `TRANSPORT=http`:

- **Put TLS in front.** The server speaks plain HTTP. Terminate TLS at a reverse proxy; never expose the port directly to the internet.
- **Keep the localhost default** (`HOST=127.0.0.1`) unless a proxy on another host must reach it.
- **Tokens.** `MCP_AUTH_TOKENS` is mandatory. Each token must be at least 32 characters; generate them randomly (for example `openssl rand -base64 32`, at least 32 random bytes). Give each client its own token and rotate by adding the new token, moving clients, then removing the old one (comma-separated list, restart to apply). Treat a token like a password.
- **`ALLOWED_HOSTS`.** Set `ALLOWED_HOSTS` to the hostnames clients use (for example `mcp.example.com`) to enable Host and Origin checks against DNS rebinding. When set it is the allow-list whatever `HOST` is, so a same-host TLS proxy that forwards the public Host header works with a local bind (add `localhost` if you also call `/mcp` directly). `/healthz` is exempt from the Host and Origin checks, since it returns no chain data. When unset, a local `HOST` allows only localhost, and a non-local `HOST` only logs a warning, leaving the bearer token as the sole protection.
- **`TRUST_PROXY`.** Behind a reverse proxy set `TRUST_PROXY` to the number of proxy hops (usually `1`) so the failed-authentication limit keys on the real client IP. Leave it at `0` when clients connect directly, because a trusted `X-Forwarded-For` header can otherwise be spoofed.
- **Rate limits.** `RATE_LIMIT_RPM` (default 60, max 10000) limits requests per token per minute. JSON-RPC batch requests are rejected so every call counts. Repeated failed authentication from one IP is limited to 20 per minute. Also apply limits at the proxy.
- **Other bounds.** Requests are capped at 1 MB, each tool call has a deadline (`TOOL_TIMEOUT_MS`), and upstream concurrency is capped (`MAX_UPSTREAM_CONCURRENCY`).
- There is no CORS support by design: browsers cannot call the server cross-origin.

## Dependencies and CI

CI runs lint, typecheck, tests with coverage, `pnpm audit --prod` at high severity, and a gitleaks scan over the full git history. GitHub Actions are pinned to commit SHAs and the workflow has read-only permissions.
