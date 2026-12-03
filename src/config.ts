import { z } from 'zod/v4';
import { alchemyUrl, CHAIN_IDS, type ChainId } from './chains.js';

export interface Config {
  transport: 'stdio' | 'http';
  rpcUrls: Partial<Record<ChainId, string>>;
  alchemyApiKey?: string;
  simulationBackend: 'rpc' | 'tenderly';
  tenderly?: { account: string; project: string; accessKey: string };
  etherscanApiKey?: string;
  host: string;
  port: number;
  allowedHosts: string[]; // Host/Origin allow-list for a non-local HOST
  trustProxy: number; // reverse-proxy hops whose X-Forwarded-For is trusted; 0 = none
  authTokens: string[];
  rateLimitRpm: number;
  cacheTtlSeconds?: number;
  logsMaxBlockRange: number;
  logsMaxRequests: number;
  toolTimeoutMs: number; // per tool call, covers all upstream work
  maxUpstreamConcurrency: number; // process-wide cap on in-flight upstream HTTP requests
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  secrets: string[]; // every value that must never appear in output
}

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

const MIN_TOKEN_LENGTH = 32;

const text = z.string().min(1);
const integer = (min: number, max = Number.MAX_SAFE_INTEGER) =>
  z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(min).max(max));

const tokenList = z.string().transform((raw, ctx) => {
  const tokens = raw
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  if (tokens.some((t) => t.length < MIN_TOKEN_LENGTH)) {
    ctx.addIssue({
      code: 'custom',
      message: `each token must be at least ${MIN_TOKEN_LENGTH} characters`,
    });
    return z.NEVER;
  }
  return tokens;
});

// A hostname only: a port, scheme or path never matches the parsed Host and would silently 403
// every request. A bracketed IPv6 literal (`[::1]`) legitimately contains colons.
const isHostname = (h: string): boolean =>
  !h.includes('/') && (h.startsWith('[') && h.endsWith(']') ? true : !h.includes(':'));

const hostList = z.string().transform((raw, ctx) => {
  const hosts = raw
    .split(',')
    .map((h) => h.trim())
    .filter((h) => h.length > 0);
  if (!hosts.every(isHostname)) {
    ctx.addIssue({
      code: 'custom',
      message: 'each entry must be a hostname without port or scheme',
    });
    return z.NEVER;
  }
  return hosts;
});

const envSchema = z.object({
  TRANSPORT: z.enum(['stdio', 'http']).default('stdio'),
  RPC_URL_ETHEREUM: text.optional(),
  RPC_URL_BASE: text.optional(),
  RPC_URL_ARBITRUM: text.optional(),
  RPC_URL_POLYGON: text.optional(),
  // Interpolated into URL paths: URL-safe characters only (error names the variable, never the value).
  ALCHEMY_API_KEY: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
  SIMULATION_BACKEND: z.enum(['rpc', 'tenderly']).default('rpc'),
  TENDERLY_ACCOUNT: text.optional(),
  TENDERLY_PROJECT: text.optional(),
  TENDERLY_ACCESS_KEY: text.optional(),
  ETHERSCAN_API_KEY: text.optional(),
  HOST: text.default('127.0.0.1'),
  PORT: integer(1, 65535).default(3000),
  ALLOWED_HOSTS: hostList.default([]),
  TRUST_PROXY: integer(0, 16).default(0),
  MCP_AUTH_TOKENS: tokenList.default([]),
  RATE_LIMIT_RPM: integer(1, 10_000).default(60),
  CACHE_TTL_SECONDS: integer(1, 86_400).optional(),
  LOGS_MAX_BLOCK_RANGE: integer(1, 100_000).default(10),
  LOGS_MAX_REQUESTS: integer(1, 1000).default(30),
  TOOL_TIMEOUT_MS: integer(1_000, 120_000).default(30_000),
  MAX_UPSTREAM_CONCURRENCY: integer(1, 64).default(8),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
});

type Env = z.output<typeof envSchema>;

/** Every environment variable the configuration reads, in schema order. */
export const CONFIG_VARIABLES: readonly string[] = Object.keys(envSchema.shape);

function withoutEmpty(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => (entry[1] ?? '') !== ''),
  );
}

function parseEnv(env: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(withoutEmpty(env));
  if (result.success) return result.data;
  // Report variable names only; values can be secrets.
  const names = [...new Set(result.error.issues.map((i) => String(i.path[0] ?? 'environment')))];
  throw new ConfigError(`Invalid configuration for: ${names.join(', ')}`);
}

const MIN_URL_SECRET_LENGTH = 16;

/**
 * Secret-looking parts of an explicit RPC URL: userinfo, long path segments and long query values
 * (provider keys), so a provider that echoes only the key part is still redacted.
 */
function urlSecretParts(raw: string): string[] {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return [];
  }
  const parts = [
    url.username,
    url.password,
    ...url.pathname.split('/'),
    ...[...url.searchParams.values()],
  ];
  const decoded = parts.flatMap((p) => {
    try {
      return [p, decodeURIComponent(p)];
    } catch {
      return [p];
    }
  });
  return decoded.filter((p) => p.length >= MIN_URL_SECRET_LENGTH || p === url.password);
}

function explicitRpcUrl(env: Env, chain: ChainId): string | undefined {
  switch (chain) {
    case 'ethereum':
      return env.RPC_URL_ETHEREUM;
    case 'base':
      return env.RPC_URL_BASE;
    case 'arbitrum':
      return env.RPC_URL_ARBITRUM;
    case 'polygon':
      return env.RPC_URL_POLYGON;
  }
}

function explicitRpcUrls(env: Env): string[] {
  return CHAIN_IDS.flatMap((chain) => explicitRpcUrl(env, chain) ?? []);
}

function resolveRpcUrls(env: Env): Partial<Record<ChainId, string>> {
  const urls: Partial<Record<ChainId, string>> = {};
  for (const chain of CHAIN_IDS) {
    const explicit = explicitRpcUrl(env, chain);
    if (explicit) urls[chain] = explicit;
    else if (env.ALCHEMY_API_KEY) {
      urls[chain] = alchemyUrl(chain, env.ALCHEMY_API_KEY);
    }
  }
  return urls;
}

function resolveTenderly(env: Env): Config['tenderly'] {
  if (env.SIMULATION_BACKEND !== 'tenderly') return undefined;
  const {
    TENDERLY_ACCOUNT: account,
    TENDERLY_PROJECT: project,
    TENDERLY_ACCESS_KEY: accessKey,
  } = env;
  if (!account || !project || !accessKey) {
    throw new ConfigError(
      'SIMULATION_BACKEND=tenderly requires TENDERLY_ACCOUNT, TENDERLY_PROJECT and TENDERLY_ACCESS_KEY',
    );
  }
  return { account, project, accessKey };
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const parsed = parseEnv(env);
  const rpcUrls = resolveRpcUrls(parsed);
  if (Object.keys(rpcUrls).length === 0) {
    throw new ConfigError(
      'No chain enabled: set ALCHEMY_API_KEY or at least one RPC_URL_* variable',
    );
  }
  if (parsed.TRANSPORT === 'http' && parsed.MCP_AUTH_TOKENS.length === 0) {
    throw new ConfigError('MCP_AUTH_TOKENS is required when TRANSPORT=http');
  }
  const tenderly = resolveTenderly(parsed);
  const secrets = [
    parsed.ALCHEMY_API_KEY,
    ...parsed.MCP_AUTH_TOKENS,
    tenderly?.accessKey,
    parsed.ETHERSCAN_API_KEY,
    ...Object.values(rpcUrls),
    ...explicitRpcUrls(parsed).flatMap(urlSecretParts),
  ].filter((s): s is string => Boolean(s));

  return {
    transport: parsed.TRANSPORT,
    rpcUrls,
    alchemyApiKey: parsed.ALCHEMY_API_KEY,
    simulationBackend: parsed.SIMULATION_BACKEND,
    tenderly,
    etherscanApiKey: parsed.ETHERSCAN_API_KEY,
    host: parsed.HOST,
    port: parsed.PORT,
    allowedHosts: parsed.ALLOWED_HOSTS,
    trustProxy: parsed.TRUST_PROXY,
    authTokens: parsed.MCP_AUTH_TOKENS,
    rateLimitRpm: parsed.RATE_LIMIT_RPM,
    cacheTtlSeconds: parsed.CACHE_TTL_SECONDS,
    logsMaxBlockRange: parsed.LOGS_MAX_BLOCK_RANGE,
    logsMaxRequests: parsed.LOGS_MAX_REQUESTS,
    toolTimeoutMs: parsed.TOOL_TIMEOUT_MS,
    maxUpstreamConcurrency: parsed.MAX_UPSTREAM_CONCURRENCY,
    logLevel: parsed.LOG_LEVEL,
    secrets: [...new Set(secrets)],
  };
}
