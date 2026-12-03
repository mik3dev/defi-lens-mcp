# Phase 8 gate, checks 1 and 4: README commands in a fresh node:22 container (no clone), package installed from the tarball into a project directory (npm i defi-lens-mcp-0.1.0.tgz), so 'npx -y defi-lens-mcp' resolves to the local bin. Key via -e ALCHEMY_API_KEY from a host subshell.
# R2 (pinned registry form) cannot be verified before publishing; its result here only shows npx resolving the local 0.1.0 install. Marked post-release check pending in the record.
# R3 prints an Inspector URL with a session token; only the 'up and running' line is kept here.
# Inspector 2.17.0 (npx resolves the latest): CLI mode takes --cli --method <m> before '--'.

node v22.23.5, npm 10.9.9; no repository clone; only the packed tarball is mounted
local install: `-- defi-lens-mcp@0.1.0

### R1 README: ALCHEMY_API_KEY=<key> npx -y defi-lens-mcp  (stdio, stdin held open 8 s)
exit(124=still serving at timeout)=124
stdout bytes: 0

### R2 README: npx -y defi-lens-mcp@0.1.0  (pinned form; needs the registry)
exit=0

### R3 README: Inspector web UI command, verbatim (25 s)
exit=124
up and running lines: 1
MCP Inspector Web is up and running at:

### R4 Inspector CLI mode (headless stand-in for the web UI): tools/list
exit=0
tools: 7 get_aave_positions, get_large_movements, get_pool_state, get_swap_quote, get_token_balances, get_uniswap_positions, simulate_transaction

### R5 Inspector CLI tools/call get_pool_state chain=ethereum pool=0x88e6...5640 (README example)
exit=0
isError: false chain: ethereum block: 26550610 pair: USDC/WETH feeTier: 500 warnings: []

### R6 README: openssl rand -base64 32 (token length in chars)
length: 44

### R7 README (no Docker): TRANSPORT=http MCP_AUTH_TOKENS=<token> npx -y defi-lens-mcp
curl http://127.0.0.1:3000/healthz -> {"status":"ok"} [HTTP 200]
POST /mcp without token -> HTTP 401
POST /mcp wrong token -> HTTP 401
tools/list: 7 tools
 - get_aave_positions
 - get_large_movements
 - get_pool_state
 - get_swap_quote
 - get_token_balances
 - get_uniswap_positions
 - simulate_transaction

### R8 README: MCP_AUTH_TOKENS missing in HTTP mode must refuse to start
exit=1
MCP_AUTH_TOKENS is required when TRANSPORT=http
