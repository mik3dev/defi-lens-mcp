import { McpServer } from '@modelcontextprotocol/server';
import type { AppContext } from './context.js';
import { register as registerGetAavePositions } from './tools/get-aave-positions.js';
import { register as registerGetLargeMovements } from './tools/get-large-movements.js';
import { register as registerGetPoolState } from './tools/get-pool-state.js';
import { register as registerGetSwapQuote } from './tools/get-swap-quote.js';
import { register as registerGetTokenBalances } from './tools/get-token-balances.js';
import { register as registerGetUniswapPositions } from './tools/get-uniswap-positions.js';
import { SERVER_INSTRUCTIONS } from './tools/shared.js';
import { register as registerSimulateTransaction } from './tools/simulate-transaction.js';

export const SERVER_NAME = 'defi-lens-mcp';

/** Builds the MCP server and registers every tool; nothing else happens here. */
export function buildServer(ctx: AppContext, version: string): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version },
    { instructions: SERVER_INSTRUCTIONS },
  );
  registerGetAavePositions(server, ctx);
  registerGetLargeMovements(server, ctx);
  registerGetPoolState(server, ctx);
  registerGetSwapQuote(server, ctx);
  registerGetTokenBalances(server, ctx);
  registerGetUniswapPositions(server, ctx);
  registerSimulateTransaction(server, ctx);
  return server;
}
