#!/usr/bin/env node
import { type Config, ConfigError, loadConfig } from './config.js';
import { createContext } from './context.js';
import { redact } from './lib/errors.js';
import { readVersion } from './lib/version.js';
import { startHttp } from './transports/http.js';
import { startStdio } from './transports/stdio.js';

let config: Config | undefined;

const FORCE_EXIT_MS = 5000;

/** Closes the transport on SIGINT/SIGTERM and exits 0; a timer forces exit if close hangs. */
function exitOnSignals(transport: { close(): Promise<void> }): void {
  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    setTimeout(() => process.exit(0), FORCE_EXIT_MS).unref();
    transport.close().then(
      () => process.exit(0),
      (e: unknown) => {
        process.stderr.write(`${fatalMessage(e)}\n`);
        process.exit(1);
      },
    );
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function main(): Promise<void> {
  config = loadConfig(process.env);
  const ctx = createContext(config);
  const transport =
    config.transport === 'stdio' ? await startStdio(ctx, readVersion()) : await startHttp(ctx);
  exitOnSignals(transport);
}

/** Never echoes an unredacted message: a startup error can embed an RPC URL or API key. */
function fatalMessage(e: unknown): string {
  if (e instanceof ConfigError) return e.message;
  if (config && e instanceof Error) return `Fatal: ${redact(e.message, config.secrets)}`;
  return `Fatal: startup failed (${e instanceof Error ? e.name : 'unknown error'})`;
}

main().catch((e: unknown) => {
  process.stderr.write(`${fatalMessage(e)}\n`);
  process.exit(1);
});
