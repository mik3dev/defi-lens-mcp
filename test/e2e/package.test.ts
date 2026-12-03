import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { chainEndpoint } from '../helpers/chain-endpoint.js';
import { connectStdio, runToExit } from '../helpers/mcp-client.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const POOL_FIXTURE = 'e2e-pool-state';
const ALLOWED_ROOT_FILES = new Set(['README.md', 'LICENSE', 'package.json']);
// A real `npm install` of the tarball needs the registry and several seconds.
const INSTALL_TEST_TIMEOUT_MS = 240_000;
const EXIT_TIMEOUT_MS = 30_000;

/** Runs npm with a clean environment (no inherited npm_config_* from pnpm). */
function npm(args: string[], cwd: string): string {
  return execFileSync('npm', args, {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

describe('npm package', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'defi-lens-pack-'));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  it('packs only the built output and docs', { timeout: 60_000 }, () => {
    const [pack] = JSON.parse(npm(['pack', '--dry-run', '--json', '--ignore-scripts'], ROOT)) as {
      files: { path: string }[];
    }[];
    const paths = (pack?.files ?? []).map((f) => f.path);
    expect(paths).toContain('dist/index.js');
    for (const path of paths) {
      expect(path.startsWith('dist/') || ALLOWED_ROOT_FILES.has(path), path).toBe(true);
    }
    expect(paths.filter((p) => /\.env|fixtures|\.test\./.test(p))).toEqual([]);
  });

  it('the packed tarball runs as a CLI', { timeout: INSTALL_TEST_TIMEOUT_MS }, async () => {
    const packDir = join(scratch, 'pack');
    const installDir = join(scratch, 'install');
    mkdirSync(packDir);
    mkdirSync(installDir);
    npm(['pack', '--ignore-scripts', '--pack-destination', packDir], ROOT);
    const [tarball] = readdirSync(packDir);
    expect(tarball).toMatch(/^defi-lens-mcp-.*\.tgz$/);
    npm(['init', '-y'], installDir);
    npm(['install', '--no-audit', '--no-fund', join(packDir, tarball ?? '')], installDir);

    const endpoint = await chainEndpoint('ethereum', POOL_FIXTURE);
    const session = await connectStdio(
      { RPC_URL_ETHEREUM: endpoint.rpcUrl },
      { command: 'npx', args: ['--no-install', 'defi-lens-mcp'], cwd: installDir },
    );
    try {
      const { tools } = await session.client.listTools();
      expect(tools).toHaveLength(7);
    } finally {
      await session.close();
      await endpoint.stop();
    }
  });

  it(
    'prints a configuration error and exits 1 with no environment',
    async () => {
      const { code, stderr } = await runToExit({});
      expect(code).toBe(1);
      expect(stderr).toMatch(/RPC_URL_|ALCHEMY_API_KEY/);
    },
    EXIT_TIMEOUT_MS,
  );
});
