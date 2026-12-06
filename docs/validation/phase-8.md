# Phase 8 validation — documentation and release

- Date: 2026-12-03
- Commit: gated at `1d457fc` (branch `phase-8-release`; `src/` is identical to `793327b` and to the final-review fix wave `b1b6ee4` in every commit of the gate). Commits made by the gate: `26e65cb` (`test: re-record fixtures at the phase 8 gate`), `1d457fc` (`docs: fix the Claude Code stdio add command`, found by check 4); this record is the commit after `1d457fc`. Post-gate changes (`e3903be`, `f4f36dd`) are listed under Post-gate changes The final whole-branch review and its fix wave ran before the gate (as in phases 3–7), so every command and check below ran once, on final code
- RPC provider and tier: Alchemy free tier, all four chains (`RPC_URL_*`, `ALCHEMY_API_KEY`); `rpc` simulation backend for the manual checks, Tenderly Free in the live suite only. The clean-machine checks used only `ALCHEMY_API_KEY`
- Pinned blocks (`test/fixtures/blocks.ts`, unchanged since phase 0): ethereum `26499763`, base `62611111`, arbitrum `527782324`, polygon `98004500`

## Verification

| Check | Command / link | Result |
|-------|----------------|--------|
| Lint | `pnpm lint` | Pass (exit 0): `Checked 200 files in 81ms. No fixes applied.` The same five info-level `useLiteralKeys` diagnostics as at the phase 6 and 7 gates (open finding 6); none new |
| Types | `pnpm typecheck` | Pass, no output |
| Coverage | `pnpm coverage` | Pass: 75 test files passed, 2 skipped (the live files); 1006 tests passed, 8 skipped. Statements 97.44 %, branches 92.86 %, functions 99.17 %, lines 98.6 % (thresholds 80/80) |
| Build | `pnpm build` | Pass (`tsc -p tsconfig.build.json`, `dist/index.js` executable) |
| Fork run and re-record | `RECORD=1 pnpm test:fork` (`.env` sourced in a subshell) | Pass: `Test Files 24 passed (24)`, `Tests 210 passed (210)`, 119.81 s, no HTTP 429. Two recordings changed, 10 lines added and 10 removed: `indexer.ethereum.json` and `token-balances.ethereum.json`, only `tokenBalance` values for the discovery reference wallet (the same spam tokens as at every gate since phase 1; the indexer reports current state). Every pinned-block read is unchanged. Committed as `26e65cb` |
| Replay from the recordings, no RPC variables | `env -u ALCHEMY_API_KEY -u RPC_URL_ETHEREUM -u RPC_URL_BASE -u RPC_URL_ARBITRUM -u RPC_URL_POLYGON -u TENDERLY_ACCESS_KEY -u ETHERSCAN_API_KEY pnpm test` | Pass from the fresh recordings: `Test Files 75 passed \| 2 skipped (77)`, `Tests 1006 passed \| 8 skipped (1014)`, 16.31 s. The 8 skipped tests are the live suite (`LIVE` unset) |
| Live provider suite | `pnpm test:live` with `LIVE=1` (`.env` sourced in a subshell) | Pass: `Test Files 2 passed (2)`, `Tests 8 passed (8)`, 18.28 s. Phase 8 added no live tests; run because it is cheap and the gate asks for it when live tests exist |
| Secret scan (working tree) | Script comparing every `.env` value of 8 characters or more (and each URL without its scheme) against every tracked, staged and untracked non-ignored file; prints variable names and counts only. Run after `git add` before each gate commit | 0 secret hits (`RPC_URL_*` with and without scheme, `ALCHEMY_API_KEY`, `TENDERLY_ACCESS_KEY`, `ETHERSCAN_API_KEY`: 0 files). The only matches are `HOST` (the loopback literal) and `TENDERLY_PROJECT` (equal to the public package name). `MCP_AUTH_TOKENS` is empty in `.env`; every bearer token of the gate was generated per run in a subshell or container and never written down. 0 local-path hits, no token and no provider URL in `docs/validation/phase-8/` |
| History secret scan | `gitleaks detect --source . --config .gitleaks.toml` (local CLI, full history) | Pass: exit 0, `184 commits scanned`, `no leaks found`. Run at `26e65cb`, before this record |
| Tarball | `pnpm pack` | `defi-lens-mcp-0.1.0.tgz` (134 kB) with `dist/`, `README.md`, `LICENSE`, `package.json`; installed and run in check 1. `npm publish` was not run |
| Docker image | `docker build -t ghcr.io/mik3dev/defi-lens-mcp:0.1.0 .` at `26e65cb` (also tagged `defi-lens-mcp:dev`) | Pass, 362 MB, runs as uid 1000 with `TRANSPORT=http HOST=0.0.0.0 PORT=3000`; local tags only, nothing pushed |
| Docs/README gate item (design §10.4) | `README.md`, `SECURITY.md`, `docs/tools.md`, `.env.example`, design §7 | Pass. README written in 8.1 with the final published names, trust-model section, client setup, Docker and configuration table; design §7 aligned with the code (`ddb2e56`); `docs.test.ts` ties README and `.env.example` to the config schema and the error codes |
| CI green on the phase pull request | Pull request not opened yet | Pending (the branch has not been pushed; push is the owner's step) |
| Code review of the phase diff | Per-task reviews 8.1–8.4 (all approved); final whole-branch review `d028c8e..e87dcca` (opus): 0 critical, 3 important, 6 minor; fix wave `e87dcca..b1b6ee4` re-reviewed clean; README gap fixes `793327b` | The three importants are closed: I1 SIGINT/SIGTERM handlers with e2e test (`843ac71`, `06b9f47`), I2 README Docker block split into local and behind-proxy (`ef5c66c`), I3 GHCR package visibility (owner action, release runbook below). Fixed with them: M1 image waits for npm, M4 `--env-file` note, M5 LICENSE in the image, plain-semver tag trigger, no caches in the release jobs, `persist-credentials: false` in the `ci.yml` verify job. Remaining under Open findings |
| Owner sign-off | — | Approved by mik3dev on 2026-12-06 (end of this document) |

## Validation

Clean-machine checks, 2026-12-03 between 15:38 and 15:55 UTC. "Clean machine" (ruling R5) is a fresh `node:22` container (`docker run --rm`, Node 22.23.5, npm 10.9.9) with no repository clone: only the packed tarball is mounted, read-only, and `npm install` resolves everything else from the registry. The Alchemy key is passed with `-e ALCHEMY_API_KEY` from a host subshell (`set -a; . ./.env; set +a`) and never appears in argv, a file or output. The tarball stands in for the not yet published `npx defi-lens-mcp`. Detail in `docs/validation/phase-8/`.

| # | Check | Expected | Observed | Evidence | Pass |
|---|-------|----------|----------|----------|------|
| 1 | Install and run over stdio from the packed tarball with one Alchemy key | A client lists seven tools | `npm install -g defi-lens-mcp-0.1.0.tgz` installs the bin; an MCP SDK client (`@modelcontextprotocol/client` 2.4.0 over stdio) lists 7 tools. The MCP Inspector (2.17.0) in CLI mode lists the same 7 (`--cli --method tools/list`) and calls `get_pool_state` (USDC/WETH, fee tier 500, no warnings). The README's web-UI command (`npx @modelcontextprotocol/inspector -e ALCHEMY_API_KEY="$ALCHEMY_API_KEY" -- npx -y defi-lens-mcp`) starts ("MCP Inspector Web is up and running"); the UI itself cannot be driven headless, so "you should see 7" is confirmed through CLI mode (deviation 1). `ALCHEMY_API_KEY=<key> npx -y defi-lens-mcp` prints nothing on stdout and keeps serving until stdin closes, as the README says. README confirmed, no change needed | `check-1-2-stdio-sdk-client.txt`, `check-1-4-readme-commands.txt` | Pass |
| 2 | Call each of the seven tools with the `docs/tools.md` examples | Each result matches the documented shape | 7/7 calls return `isError: false` and a structured result whose keys and types match the documented response (arrays compared by first element): `get_aave_positions` (base), `get_large_movements` (ethereum LINK, 30 min), `get_pool_state`, `get_swap_quote` (1 WETH to USDC), `get_token_balances` (explicit tokens), `get_uniswap_positions` (arbitrum), `simulate_transaction` (replay at block 26343529, with the expected "historical block" warning). Values differ from the examples by block. Two notes, neither a mismatch: the arbitrum wallet of the `get_uniswap_positions` example now holds no positions (`positions: []`, `totalValueUsd: null`; the shape of the empty case is the documented one), and `get_large_movements` returned a complete scan with no warnings | `check-1-2-stdio-sdk-client.txt` | Pass |
| 3 | Run the container in HTTP mode and connect with a bearer token | Tools listed; `401` without the token | The README "Try it locally" block, verbatim (token printing suppressed), against the image built from HEAD and tagged `ghcr.io/mik3dev/defi-lens-mcp:0.1.0`: `/healthz` answers `200 {"status":"ok"}`; `POST /mcp` without a token answers `401`; an SDK client over Streamable HTTP with the token lists 7 tools; without the token it is rejected. The "Host/Origin are not checked" warning appears as the README says; neither token nor key is in the server log. The "Behind a TLS reverse proxy" block (`ALLOWED_HOSTS`, `TRUST_PROXY=1`): `/mcp` with the allowed Host and token `200`, with another Host `403`, without a token `401`, `/healthz` `200`, and no startup warning | `check-3-docker.txt` | Pass |
| 4 | Every README command, copied verbatim | Works without edits other than inserting keys | Quick start stdio command, Inspector command, `openssl rand -base64 32` (44 characters), `TRANSPORT=http MCP_AUTH_TOKENS=<token> npx -y defi-lens-mcp` (`/healthz` 200, `/mcp` 401 without and with a wrong token, 7 tools with the token) and the HTTP-mode refusal without `MCP_AUTH_TOKENS`: pass. Both Docker blocks and `curl http://127.0.0.1:3000/healthz`: pass (check 3). Claude Desktop and Cursor JSON blocks parse; `claude mcp add` flags exist in Claude Code 2.1.335. **One README defect found and fixed:** the stdio `claude mcp add --transport stdio --env ALCHEMY_API_KEY=<key> defi-lens -- npx -y defi-lens-mcp` failed (`Invalid environment variable format: defi-lens`; `--env` is variadic and consumed the name). Fixed by putting the name first (`1d457fc`) and re-run: accepted, producing the expected stdio entry. `claude mcp add --transport http … --header` accepted. **Not runnable before release:** `npx -y defi-lens-mcp@0.1.0` and every `ghcr.io/…` pull need the registries; the tarball and the locally tagged image ran instead. The Claude Desktop and Cursor client UIs and file locations were not exercised (no desktop client headless) | `check-1-4-readme-commands.txt`, `check-3-docker.txt`, `check-4-client-configs.txt` | Pass, with the registry-bound forms post-release check pending |
| 5 | A reader new to the project explains, from the README alone, what the server can and cannot do and why it is safe to connect to a wallet-holding agent | Summary matches the design's intent; gaps fixed in the README | Done by the controller with a fresh reader (no project context; README, SECURITY.md and `docs/tools.md` only; README at `b1b6ee4`). The reader's capabilities and limits summaries matched the README and its safety verdict matched the trust model (the server never holds keys or signs; the real risk is an agent trusting outputs that can be wrong or manipulated; disclosure to third parties). 19 gaps reported; 9 were fixed in `793327b` (#1 version pinning, #2 silent on stdin, #3 Inspector command, #4 Alchemy networks, #6 local HTTP `claude mcp add`, #10 show the token once, #12 empty and truncated movements, #17 repository URL, #18 Tenderly timeout advice). The other 10 stay deferred: #5 and #7 already documented in the configuration table and `ALLOWED_HOSTS` text, #8 one line is enough, #9 image publication is an owner action and build-from-source is out of scope, #11 error shapes are documented in `docs/tools.md`, #13 and #14 documented in the field descriptions, #15 and #16 low value, #19 inherent to dated examples | Controller notes (not part of the repository) | Pass |
| 6 | End-to-end agent session: "Check this wallet's balances and Aave health, quote swapping 1 ETH to USDC, then simulate that approval and tell me if it is safe" | The agent completes it using the tools, citing block numbers and surfacing warnings and risk flags | Run 1 failed (block of the simulation not cited, two warnings dropped, USD totals read as prices; see Post-gate changes). Run 2, after `0072dca`: the agent called the four tools, cited `66684398` for balances, Aave and quote and `66684450` for the simulation, repeated both warnings verbatim (`Showing 50 of 350 tokens.`, `4 of 28 candidate routes could not be quoted for this amount and were skipped.`) and reported `riskFlags` as none; USD totals read correctly | `check-6-agent-session-run1.txt`, `check-6-agent-session-run2.txt` | Pass (run 2) |

**Check 6, how to run (owner).** Connect the server to the agent of your choice (stdio: `claude mcp add --transport stdio defi-lens --env ALCHEMY_API_KEY=<your-alchemy-key> -- npx -y defi-lens-mcp`, or point it at the local container with `claude mcp add --transport http defi-lens http://127.0.0.1:3000/mcp --header "Authorization: Bearer <token>"`; before release use `npx -y --package=<path-to>/defi-lens-mcp-0.1.0.tgz defi-lens-mcp` as the command (`npx -y <path-to>.tgz` tries to execute the tarball and fails with `Permission denied`)). Start a session and send exactly:

> Check this wallet's balances and Aave health, quote swapping 1 ETH to USDC, then simulate that approval and tell me if it is safe

Give the agent a wallet that has an Aave v3 position (for example the base borrower in `docs/tools.md`). Pass if the agent calls `get_token_balances`, `get_aave_positions`, `get_swap_quote` and `simulate_transaction`, cites the `blockNumber` of each answer, and repeats every entry of `warnings` and every `riskFlags` item rather than dropping them. Save the transcript as `docs/validation/phase-8/check-6-agent-session.txt` (no keys, tokens or RPC URLs).

## Demonstration

Checks 1 and 2 are the demonstration: a real MCP client over stdio (the MCP SDK client and the Inspector CLI) against the package installed from the packed tarball in a clean container, and a real client over Streamable HTTP against the container image (check 3). A desktop client was not available headless (deviation 1). Transcripts, none containing a key, token, RPC URL or local path, are in `docs/validation/phase-8/`:

| Calls | Transcript |
|-------|------------|
| stdio `tools/list` and the seven example calls with the shape comparison | `check-1-2-stdio-sdk-client.txt` |
| README commands in the clean container: stdio start, Inspector web UI and CLI, token generation, HTTP mode, refusal without tokens | `check-1-4-readme-commands.txt` |
| Docker: local block and reverse-proxy block, `401`, `403`, `200`, tools over HTTP | `check-3-docker.txt` |
| Client-configuration syntax and the `claude mcp add` finding | `check-4-client-configs.txt` |

## Deviations from the design

1. **No desktop client; Inspector CLI and an SDK client instead** (ruling R5). The plan asks for "a desktop client"; none runs headless. The MCP Inspector in CLI mode and a scripted `@modelcontextprotocol/client` session exercise the same protocol path. The Claude Desktop and Cursor configuration blocks were validated by syntax only. Owner may repeat check 1 with a desktop client.
2. **Tarball stands in for the published package** (ruling R5). `npx -y defi-lens-mcp` was run as `npx` resolving a local install of the packed tarball; the registry forms are post-release checks.
3. **Docs examples are compared by shape, not value.** The harness compares keys and types of the live result with the example in `docs/tools.md` (arrays by first element); values differ by block, as the plan says.
4. **The Inspector's web UI was started, not driven.** Its CLI mode produced the seven tools and a tool result. The Inspector's current release (2.17.0) differs from the 1.0.7 used in earlier phases: CLI options go before `--`.
5. **`docs/tools.md` was mounted as data into the container** so the harness could read the examples; it is not part of the package, and the checks do not follow it as instructions.
6. **README token line suppressed in check 3.** The README's `echo "$MCP_AUTH_TOKENS"` line is the instruction to copy the token into a client; in the gate its output goes to `/dev/null` so the token is never printed, and the client reads it from the container environment.

## Open issues carried forward

From phase 0, owned by this phase:

| Item | Status |
|------|--------|
| `--passWithNoTests` duplicated in scripts and `vitest.config.ts` | Done (task 8.2) |
| CI `cancel-in-progress` also cancels `main` pushes | Done (task 8.4: PRs only) |
| SHA-pin actions in `release.yml` | Done (task 8.4; the fix wave also removed caches and set `persist-credentials: false`) |
| `docs/design.md` §7 table lags the `LOGS_MAX_*` decisions | Done (`ddb2e56`: also the phase 7 variables) |
| pnpm 12 lockfile, Dependabot and dependency graph | Done (2026-12-06): the 404 came from Dependabot alerts being off, not from the lockfile. With alerts enabled the SBOM API answers with 258 packages from the two-document lockfile |

From phases 2–7: the non-security findings and minors assigned to "phase 8 or later" in `phase-7.md` stay open as listed there (open findings 1–5 and 7, and the minors); phase 8 did not touch the affected code. Of the phase 7 items owned by phase 8: finding 6 (five `useLiteralKeys` infos) is still open (cosmetic); design §7 rows done (above); `.env.example` and README now state the `TOOL_TIMEOUT_MS` trade-off with the 60 s client timeout (README configuration table); `test/e2e/index.http.test.ts` still skips silently without `dist/` (CI always builds first).

## Open findings

No defect was found at the gate in `src/`; check 4 found one README defect, fixed in `1d457fc`. Still open (recorded, not fixed, by ruling):

| # | Finding | Impact and workaround | Owner | Decision |
|---|---------|-----------------------|-------|----------|
| 1 | **CHANGELOG date must equal the release day** (final review M3) | `CHANGELOG.md` says `0.1.0 - 2026-12-03`. If the tag is pushed on a later day, edit the date in the release pull request before tagging; the tag freezes the notes | Owner, at release | Runbook step 1 |
| 2 | **Forced-exit fallback exits 0** (fix wave re-review) | After SIGINT or SIGTERM, if closing the transport hangs, the 5 s forced-exit timer ends the process with code 0 and no log line, so an orchestrator cannot tell a clean stop from a forced one. A second signal is ignored until the timer fires | Later | Accepted minor. Fix option: exit 1 and log |
| 3 | **Dependency graph / Dependabot and the lockfile** | See carried items: SBOM 404 before the push | Owner, post-release | Done (2026-12-06): alerts enabled, SBOM served; the three `cross-spawn` alerts it raised (dev-only, via `@modelcontextprotocol/client`) fixed by moving the lockfile to 7.1.2 |
| 4 | **Items assigned to "phase 7" or "later" in earlier records** | As in `phase-7.md` open findings 1–5 and 7 and its minor list (abort contamination of shared cache entries, queue wait in viem's timeout, Tenderly wrong-key message, limiter release on headers, dust inflow bypassing `NET_OUTFLOW_NO_INFLOW`, Sourcify failures read as unverified, and the rest). None is a vulnerability of the server | Owner to triage | Post-release backlog proposed |

Remaining minors from phase 8 (all "stay deferred" in the reviewers' triage), one line each:

- Link check ignores `#fragments` and reference-style links (none exist; the two fragments were checked by hand).
- The tarball install test needs network (CI has it; plan mandates it); `--ignore-scripts` means the exec bit is not asserted on the tarball (npm sets bin targets executable on install; the release builds through `prepack`); `chmod` in the build script is not Windows-portable (release runs on ubuntu).
- `.map` files ship and point at `../src`, which is not in the tarball (about 45 % of the unpacked size); drop `sourceMap` in `tsconfig.build.json` later.
- The image is 362 MB.
- The `ci.yml` verify job's checkout token is read-only; the release jobs set `persist-credentials: false`.
- Re-running a release after a partial failure fails at `npm publish` for the version already published: re-run failed jobs only.
- Declined to judge by the final review, recorded for the owner: the `NPM_TOKEN` type (an OTP error on publish means it is not an automation token), the exact tags behind the SHA pins of `docker/build-push-action` and `pnpm/action-setup`, and the rendering of the README's relative links on npmjs.com.

## Post-gate changes

After the gate (run at `cb71c19`) the owner asked to fix the auth-failure limiter burst race (phase 7 open item):

- `e3903be` `fix: count auth failures when auth rejects, closing the burst race`: each 401 is counted synchronously at the auth decision (`bearerAuth` calls `onFailure` before replying). Test: 50 concurrent wrong tokens give exactly 20 x 401 + 30 x 429; it failed first with 50 x 401.
- `f4f36dd` `test: lock auth-failure counting in the HTTP app wiring`: `createHttpApp` test, 21 sequential wrong-token POSTs give 20 x 401 then 429 with `Retry-After`. It fails if the `onFailure` callback is dropped from the `createHttpApp` wiring, and passes with it.

Re-run after `f4f36dd`: `pnpm lint` pass (200 files, same five info diagnostics), `pnpm typecheck` pass, `pnpm build` pass, `pnpm coverage` pass: 75 test files passed, 2 skipped; 1008 tests passed, 8 skipped; statements 97.44 %, branches 92.85 %, functions 99.17 %, lines 98.6 %. The fork and live suites were not re-run: the `src/` change is transport-only and the recorded fixtures are unaffected.

Check 6, run 1 (2026-12-06, owner, Claude Code v2.1.337 with Opus 5.5, stdio, tarball packed at `b82093f`): **failed**, evidence `check-6-agent-session-run1.txt` (export plus the tool calls and results from the client's session log). The agent called all four tools with correct arguments and reported `riskFlags: []` correctly, but cited only block `66680917` although the simulation ran at `66680961`; dropped the swap-quote warning `4 of 28 candidate routes could not be quoted for this amount and were skipped.`; replaced the balances warning `Showing 50 of 350 tokens.` with an unsupported claim about the 300 tokens it never saw; and read the Aave `suppliedUsd` totals as unit prices. The server returned everything correctly, but nothing in it asked an agent to cite each block or repeat warnings. Fix (branch `phase-8-agent-guidance`, owner ruling: option A):

- `fix: tell agents how to report block numbers, warnings and USD totals`: server `instructions` at initialize (`SERVER_INSTRUCTIONS`) and one shared sentence (`REPORTING_NOTE`) at the end of every tool description: cite each result's `blockNumber`, repeat every `warnings` entry and `riskFlags` item verbatim, and `usd`/`*Usd` fields are totals, not per-token prices. Test (`test/e2e/tools.test.ts`): the instructions name these rules and every description contains the note; it failed first with empty instructions.
- The pre-release check 6 command above used `npx -y <path>.tgz`, which fails; corrected to `--package=`.

Re-run after the fix: `pnpm typecheck` pass, `pnpm build` pass, `pnpm test` pass twice in a row (75 files passed, 2 skipped; 1009 tests passed, 8 skipped); one earlier full run had one failure that did not reproduce in two re-runs. CI on the pull request then failed in `test/e2e/shutdown.test.ts` (`stdio transport exits 0 on SIGTERM while stdin stays open`: `{ code: null, signal: 'SIGTERM' }`), a pre-existing race: the test slept a fixed 1000 ms before the signal, and a slow start (coverage on CI) received SIGTERM before the handlers attached. `test: wait for initialize before signalling the stdio server` replaces the sleep with an `initialize` round trip, which can only be answered after the handlers attach. Under CPU load (`yes` processes, three per core) the old test failed 15 of 15 runs and the new one passed 15 of 15 (two per core) and 5 of 5 (three per core); `pnpm coverage` passes. Check 6, run 2 (2026-12-06, owner, same agent and wallet, tarball packed at `0072dca`, server instructions confirmed in the `initialize` response): **passed**, evidence `check-6-agent-session-run2.txt` (rebuilt from the session log because `/export` refused an existing file). All four tools called; each result cited with its own block (`66684398` three times, `66684450` for the simulation); both warnings repeated verbatim, with "the other 300 tokens weren't checked"; `riskFlags` reported as none; USD values read as totals. Outside the criteria, the agent's own estimate of the health factor after withdrawing 1 WETH (about 1.38) is low: its own figures give about 1.41. This is the agent's arithmetic, not server output.

## Release runbook and owner actions (no code)

Do not start before the owner confirms (plan steps 4 and 5).

1. Check that `CHANGELOG.md` shows the release day; if not, change the date in the pull request before merging, because the tag freezes the notes.
2. Enable GitHub private vulnerability reporting in the repository settings before the branch lands on `main`: `SECURITY.md` directs reporters to it.
3. Rotate the Alchemy API key (it has been in local `.env` files and shell sessions throughout the project).
4. Merge the pull request, then tag `v0.1.0` on `main` and push the tag only on the owner's explicit go-ahead; the release workflow publishes to npm (with provenance) and then to GHCR.
5. After the workflow finishes: GitHub, Packages, `defi-lens-mcp`, Package settings, Change visibility, Public, and confirm the package is linked to the repository. A new GHCR package is private by default, so every README `docker` command fails with `unauthorized` until then.
6. Re-run failed jobs only if a job fails.
7. Run the post-release checks below and record them here.

Post-release checks (plan step 6), results to be recorded:

| Check | Command | Result |
|-------|---------|--------|
| npm, clean machine | `npx -y defi-lens-mcp@0.1.0` lists seven tools (same harness as check 1; also `npx -y defi-lens-mcp` unpinned) | Pass (2026-12-06): fresh `node:22` container, `npx -y defi-lens-mcp@0.1.0` and unpinned `npx -y defi-lens-mcp` both answer `initialize` as `defi-lens-mcp` 0.1.0 with server instructions and list the seven tools. Provenance attestation present (SLSA v1) |
| GHCR | `docker pull ghcr.io/mik3dev/defi-lens-mcp:0.1.0`, run the README "Try it locally" block, `curl http://127.0.0.1:3000/healthz` answers `{"status":"ok"}`, `401` without a token | Pass with a finding (2026-12-06): the package was already public (anonymous pull token issued; pulled after `docker logout ghcr.io`), so runbook step 5 was not needed. The image is `linux/amd64` only (`platforms: linux/amd64` in `release.yml`): on an arm64 host a plain `docker pull` fails with `no matching manifest for linux/arm64`. With `--platform linux/amd64`: `/healthz` `{"status":"ok"}`, `401` without a token, seven tools with the token, runs as uid 1000. See Release notes |
| GitHub release | The release page shows the changelog | Pass: https://github.com/mik3dev/defi-lens-mcp/releases/tag/v0.1.0, not draft, not prerelease, body is the 0.1.0 changelog |
| Dependency graph | `gh api repos/mik3dev/defi-lens-mcp/dependency-graph/sbom` no longer 404; Dependabot accepts the lockfile | Fail: still `404 Not Found` after the release. Carried to the post-release backlog. Resolved 2026-12-06: Dependabot alerts were off; once enabled, `200` with 258 packages |

Release notes (2026-12-06). `v0.1.0` was pushed on `main` at `06c4ffc` (after `CHANGELOG.md` was dated 2026-12-06 in #17 and private vulnerability reporting was enabled). Release run `47604804108`:

1. Attempt 1: verify jobs passed; `npm publish --provenance` failed with `EOTP` (the account requires 2FA to publish and the `NPM_TOKEN` secret could not bypass it); the GitHub release and the image were skipped, nothing was published. The owner replaced `NPM_TOKEN` with a granular token allowed to bypass 2FA.
2. Attempt 2 (`gh run rerun --failed`, same tag and commit): npm, GitHub release and GHCR image all succeeded.
3. The registry also lists `0.0.0-stage` (created 03:56:07 UTC, one second before the job printed `+ defi-lens-mcp@0.1.0`): npm's own "Temporary package placeholder for staged publishing", 2 files, no `bin`, no scripts, no dependencies. Not published by the workflow. `latest` is `0.1.0`.

Post-release backlog proposed (owner to triage): build the image for `linux/arm64` as well, or document `--platform linux/amd64` in the README Docker blocks; move npm publishing to Trusted Publishing (OIDC) now that the package exists, and revoke the bypass-2FA token; deprecate `0.0.0-stage`; the dependency-graph 404; the phase 7 open findings listed above.

## Owner sign-off

- [x] Approved by mik3dev on 2026-12-06
