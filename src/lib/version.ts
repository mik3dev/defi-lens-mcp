import { createRequire } from 'node:module';

/** The package version, read once from package.json (same relative depth from src/ and dist/). */
export function readVersion(): string {
  const pkg = createRequire(import.meta.url)('../../package.json') as { version: string };
  return pkg.version;
}
