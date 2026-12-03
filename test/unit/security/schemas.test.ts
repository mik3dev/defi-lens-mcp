import type { Tool } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testContext } from '../../helpers/context.js';
import { connectInMemory } from '../../helpers/tool-server.js';

const EXPECTED_TOOLS = [
  'get_aave_positions',
  'get_large_movements',
  'get_pool_state',
  'get_swap_quote',
  'get_token_balances',
  'get_uniswap_positions',
  'simulate_transaction',
];
const KEY_LIKE = /key|secret|mnemonic|seed|signature|private|password/i;
const ENVELOPE_FIELDS = ['chain', 'blockNumber', 'blockTimestamp', 'data', 'warnings'];

type Schema = Record<string, unknown>;

/** Every JSON Schema node reachable from `root`, with the property-name path that led there. */
function walk(root: unknown, path: string[] = []): { node: Schema; path: string[] }[] {
  if (root === null || typeof root !== 'object') return [];
  if (Array.isArray(root)) return root.flatMap((child, i) => walk(child, [...path, `[${i}]`]));
  const node = root as Schema;
  const own = [{ node, path }];
  const nested = Object.entries(node).flatMap(([key, child]) =>
    key === 'properties' && child !== null && typeof child === 'object'
      ? Object.entries(child).flatMap(([name, sub]) => walk(sub, [...path, name]))
      : walk(child, path),
  );
  return [...own, ...nested];
}

function propertyNames(schema: unknown): string[] {
  return walk(schema).flatMap(({ node }) =>
    node.properties && typeof node.properties === 'object' ? Object.keys(node.properties) : [],
  );
}

describe('tool schemas', () => {
  let tools: Tool[];
  let close: () => Promise<void>;

  beforeAll(async () => {
    const session = await connectInMemory(testContext({}));
    close = session.close;
    tools = (await session.client.listTools()).tools;
  });
  afterAll(async () => {
    await close?.();
  });

  it('lists exactly the seven tools', () => {
    expect(tools.map((t) => t.name).sort()).toEqual(EXPECTED_TOOLS);
  });

  it('no tool input has a key-like field', () => {
    for (const tool of tools) {
      const offending = propertyNames(tool.inputSchema).filter((n) => KEY_LIKE.test(n));
      expect(offending, tool.name).toEqual([]);
    }
  });

  it('every tool is annotated read-only', () => {
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
      expect(tool.annotations?.destructiveHint, tool.name).not.toBe(true);
    }
  });

  it('every tool has an outputSchema with the envelope fields', () => {
    for (const tool of tools) {
      const properties = Object.keys((tool.outputSchema?.properties ?? {}) as Schema);
      expect(properties.sort(), tool.name).toEqual([...ENVELOPE_FIELDS].sort());
    }
  });

  it('every numeric, array and free-text input has an upper bound', () => {
    const unbounded: string[] = [];
    for (const tool of tools) {
      for (const { node, path } of walk(tool.inputSchema)) {
        const where = `${tool.name}.${path.join('.')}`;
        if ((node.type === 'number' || node.type === 'integer') && node.maximum === undefined) {
          unbounded.push(where);
        }
        if (node.type === 'array' && node.maxItems === undefined) unbounded.push(where);
        const constrained = node.enum !== undefined || node.const !== undefined;
        if (node.type === 'string' && !constrained && node.maxLength === undefined) {
          // Address and hex patterns have a fixed length; anything else needs an explicit cap.
          if (node.pattern === undefined) unbounded.push(where);
        }
      }
    }
    expect(unbounded).toEqual([]);
  });
});
