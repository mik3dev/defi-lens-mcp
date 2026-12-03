import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CONFIG_VARIABLES } from '../../src/config.js';
import { ERROR_CODES } from '../../src/lib/errors.js';
import { testContext } from '../helpers/context.js';
import { connectInMemory } from '../helpers/tool-server.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const README = join(ROOT, 'README.md');
const TOOLS_DOC = join(ROOT, 'docs', 'tools.md');
const ENV_EXAMPLE = join(ROOT, '.env.example');

/** A tool-name-shaped identifier (get_* or simulate_*), not part of a longer word like eth_getLogs. */
const TOOL_NAME = /(?<![\w])(?:get|simulate)_[a-z_]*[a-z]/g;
/** Inline Markdown links and images: [text](target). */
const LINK = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

const read = (path: string): string => readFileSync(path, 'utf8');

/** First cell of every Markdown table row, trimmed. */
function firstCells(markdown: string): string[] {
  return markdown
    .split('\n')
    .filter((line) => line.trimStart().startsWith('|'))
    .map((line) => line.split('|')[1]?.trim() ?? '');
}

/** Every Markdown table cell, trimmed. */
function tableCells(markdown: string): string[] {
  return markdown
    .split('\n')
    .filter((line) => line.trimStart().startsWith('|'))
    .flatMap((line) => line.split('|').map((cell) => cell.trim()));
}

/** Text of every level-2 heading. */
function headings(markdown: string): string[] {
  return [...markdown.matchAll(/^## +(.+?)\s*$/gm)].map((m) => m[1] ?? '');
}

/** Markdown files whose relative links are checked: README.md and docs/*.md. */
function linkedDocs(): string[] {
  const docs = readdirSync(join(ROOT, 'docs'))
    .filter((name) => name.endsWith('.md'))
    .map((name) => join(ROOT, 'docs', name));
  return [README, ...docs];
}

function isRelative(target: string): boolean {
  return !/^[a-z][a-z0-9+.-]*:/i.test(target) && !target.startsWith('#');
}

describe('documentation', () => {
  let registered: string[];
  let close: () => Promise<void>;

  beforeAll(async () => {
    const session = await connectInMemory(testContext({}));
    close = session.close;
    registered = (await session.client.listTools()).tools.map((t) => t.name).sort();
  });
  afterAll(async () => {
    await close?.();
  });

  it('documents every registered tool in the README table and in docs/tools.md', () => {
    const readmeCells = firstCells(read(README));
    const toolHeadings = headings(read(TOOLS_DOC));
    for (const name of registered) {
      expect(readmeCells, `README table row for ${name}`).toContain(`\`${name}\``);
      expect(toolHeadings, `docs/tools.md heading for ${name}`).toContain(name);
    }
  });

  it('documents no tool that is not registered', () => {
    for (const path of [README, TOOLS_DOC]) {
      const mentioned = new Set(read(path).match(TOOL_NAME) ?? []);
      const unknown = [...mentioned].filter((name) => !registered.includes(name));
      expect(unknown, path).toEqual([]);
    }
  });

  it('documents every environment variable in the README and .env.example', () => {
    const cells = tableCells(read(README)).join(' ');
    const example = read(ENV_EXAMPLE);
    for (const name of CONFIG_VARIABLES) {
      expect(cells, `README configuration table: ${name}`).toContain(`\`${name}\``);
      expect(example, `.env.example: ${name}`).toMatch(new RegExp(`^${name}=`, 'm'));
    }
  });

  it('documents every error code', () => {
    const doc = read(TOOLS_DOC);
    for (const code of ERROR_CODES) {
      expect(doc, `docs/tools.md: ${code}`).toContain(`\`${code}\``);
    }
  });

  it('every relative link in README.md and docs/*.md resolves to a file', () => {
    const broken = linkedDocs().flatMap((doc) =>
      [...read(doc).matchAll(LINK)]
        .map((m) => m[1] ?? '')
        .filter(isRelative)
        .map((target) => target.split('#')[0] ?? '')
        .filter((path) => path !== '' && !existsSync(resolve(dirname(doc), path)))
        .map((path) => `${doc}: ${path}`),
    );
    expect(broken).toEqual([]);
  });
});
