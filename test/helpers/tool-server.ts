import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import type { AppContext } from '../../src/context.js';
import { buildServer } from '../../src/server.js';

/** The full server (all seven tools) behind an in-memory client; `close` shuts both down. */
export async function connectInMemory(
  ctx: AppContext,
): Promise<{ client: Client; close(): Promise<void> }> {
  const server = buildServer(ctx, '0.0.0');
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'security-test-client', version: '0.0.0' });
  await client.connect(clientTransport);
  return { client, close: () => client.close() };
}
