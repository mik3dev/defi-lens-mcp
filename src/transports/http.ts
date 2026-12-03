import { timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import {
  hostHeaderValidation,
  localhostHostValidation,
  localhostOriginValidation,
  originValidation,
} from '@modelcontextprotocol/express';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import express from 'express';
import type { AppContext } from '../context.js';
import { readVersion } from '../lib/version.js';
import { buildServer } from '../server.js';
import { authFailureLimit, tokenRateLimit } from './rate-limit.js';
import { digest, presentedToken } from './token.js';

const BODY_LIMIT = '1mb';
const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '::1'];

/**
 * Bearer-token gate. Compares SHA-256 digests (fixed length) with timingSafeEqual against every
 * configured token, so neither token content nor length leaks through timing. Every failure
 * (missing header, wrong scheme, wrong token) produces the same response. `onFailure` runs
 * synchronously right before the 401 is sent (used to count failures per client).
 */
export function bearerAuth(
  tokens: string[],
  onFailure?: (req: express.Request) => void,
): express.RequestHandler {
  const expected = tokens.map(digest);
  return (req, res, next) => {
    const token = presentedToken(req.headers.authorization);
    const presented = digest(token ?? '');
    const matches = expected.map((candidate) => timingSafeEqual(candidate, presented));
    if (token !== undefined && matches.some(Boolean)) {
      next();
      return;
    }
    onFailure?.(req);
    res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'unauthorized' });
  };
}

function jsonRpcError(code: number, message: string) {
  return { jsonrpc: '2.0' as const, error: { code, message }, id: null };
}

function methodNotAllowed(_req: express.Request, res: express.Response): void {
  res.status(405).set('Allow', 'POST').json(jsonRpcError(-32000, 'Method not allowed'));
}

/**
 * express.json only parses application/json; for any other type req.body stays undefined and the
 * SDK transport could parse the raw body itself. Refuse such POSTs up front (fail closed).
 */
const requireJsonContentType: express.RequestHandler = (req, res, next) => {
  if (req.method === 'POST' && !req.is('application/json')) {
    res.status(415).json(jsonRpcError(-32600, 'Content-Type must be application/json'));
    return;
  }
  next();
};

/**
 * A JSON-RPC batch runs up to 100 calls in one HTTP request, which would multiply the per-token
 * budget. MCP no longer defines batching, so only a single JSON object is accepted: arrays,
 * scalars and a missing body are refused.
 */
const requireSingleMessage: express.RequestHandler = (req, res, next) => {
  const body: unknown = req.body;
  if (req.method === 'POST' && (typeof body !== 'object' || body === null || Array.isArray(body))) {
    const batch = Array.isArray(body);
    res
      .status(400)
      .json(
        jsonRpcError(-32600, batch ? 'Batch requests are not supported' : 'Invalid request body'),
      );
    return;
  }
  next();
};

function handlePost(ctx: AppContext, version: string): express.RequestHandler {
  return async (req, res) => {
    const server = buildServer(ctx, version);
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close().catch(() => undefined);
      void server.close().catch(() => undefined);
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      ctx.logger.error('mcp request failed', { error: e });
      if (!res.headersSent) res.status(500).json(jsonRpcError(-32603, 'Internal server error'));
    }
  };
}

function errorHandler(ctx: AppContext): express.ErrorRequestHandler {
  return (err: unknown, _req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const status = (err as { status?: number } | null)?.status;
    if (status === 413) {
      res.status(413).json(jsonRpcError(-32600, 'Request body too large'));
    } else if (status === 415) {
      res.status(415).json(jsonRpcError(-32600, 'Unsupported content encoding or charset'));
    } else if (status === 400) {
      res.status(400).json(jsonRpcError(-32700, 'Invalid JSON'));
    } else {
      ctx.logger.error('http request failed', { error: err });
      res.status(500).json(jsonRpcError(-32603, 'Internal server error'));
    }
  };
}

/**
 * DNS-rebinding protection for /mcp only; /healthz returns no chain data and must answer local
 * container healthchecks whatever the Host. ALLOWED_HOSTS, when set, is the Host/Origin allow-list
 * whatever HOST is (a same-host TLS proxy forwards its public Host). Without it, a local bind
 * accepts only localhost and a non-local bind is protected only by the bearer token (logged as a
 * warning).
 */
function useHostChecks(app: express.Express, ctx: AppContext): void {
  const { host, allowedHosts } = ctx.config;
  if (allowedHosts.length > 0) {
    app.use('/mcp', hostHeaderValidation(allowedHosts), originValidation(allowedHosts));
  } else if (LOCAL_HOSTS.includes(host)) {
    app.use('/mcp', localhostHostValidation(), localhostOriginValidation());
  } else {
    ctx.logger.warn(
      'binding to a non-local HOST without ALLOWED_HOSTS: Host/Origin are not checked',
      { host },
    );
  }
}

/**
 * Express app: unauthenticated /healthz, then stateless MCP on /mcp behind
 * authFailureLimit.guard -> bearerAuth (counts its 401s) -> tokenRateLimit -> body parsing -> handler, so nothing
 * unauthenticated reaches the JSON parser.
 */
export function createHttpApp(ctx: AppContext): express.Express {
  const app = express();
  app.disable('x-powered-by');
  if (ctx.config.trustProxy > 0) app.set('trust proxy', ctx.config.trustProxy);
  useHostChecks(app, ctx);
  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok' });
  });
  const authFailures = authFailureLimit();
  app.use(
    '/mcp',
    authFailures.guard,
    bearerAuth(ctx.config.authTokens, authFailures.recordFailure),
    tokenRateLimit(ctx.config.rateLimitRpm),
    requireJsonContentType,
    express.json({ limit: BODY_LIMIT }),
    requireSingleMessage,
  );
  app.post('/mcp', handlePost(ctx, readVersion()));
  app.get('/mcp', methodNotAllowed);
  app.delete('/mcp', methodNotAllowed);
  app.use(errorHandler(ctx));
  return app;
}

/** Listens on config.host:config.port (port 0 picks a free one) and resolves once bound. */
export function startHttp(ctx: AppContext): Promise<{ port: number; close(): Promise<void> }> {
  const app = createHttpApp(ctx);
  return new Promise((resolve, reject) => {
    const httpServer = app.listen(ctx.config.port, ctx.config.host, () => {
      const { port } = httpServer.address() as AddressInfo;
      ctx.logger.info('http transport listening', { host: ctx.config.host, port });
      resolve({
        port,
        close: () =>
          new Promise<void>((done, fail) => {
            httpServer.close((e) => (e ? fail(e) : done()));
            httpServer.closeAllConnections();
          }),
      });
    });
    httpServer.once('error', reject);
  });
}
