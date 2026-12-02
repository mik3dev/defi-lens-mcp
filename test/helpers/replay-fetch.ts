import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HTTP_FIXTURES = fileURLToPath(new URL('../fixtures/http/', import.meta.url));
/** Query parameters that may carry credentials: never part of a key and never stored. */
const SECRET_PARAM = /^(api[-_]?key|key|token|access[-_]?token|secret|auth)$/i;

/** One recorded exchange. Only method, key-free URL, status and body: never headers or secrets. */
export interface HttpEntry {
  method: string;
  url: string;
  status: number;
  body: unknown;
}

export interface ReplayOptions {
  /** Directory of the fixture files (default: test/fixtures/http). */
  dir?: string;
  /** Record instead of replay (default: RECORD=1 and LIVE=1). */
  record?: boolean;
  /** Fetch used when recording (default: the global fetch). */
  live?: typeof fetch;
}

/** `origin + path + sorted non-secret query`: the replay key and the stored URL. */
export function cleanUrl(input: string): string {
  const url = new URL(input);
  const kept = [...url.searchParams.entries()]
    .filter(([name]) => !SECRET_PARAM.test(name))
    .sort(([a], [b]) => a.localeCompare(b));
  const query = new URLSearchParams(kept).toString();
  return `${url.origin}${url.pathname}${query === '' ? '' : `?${query}`}`;
}

const keyOf = (method: string, url: string): string => `${method.toUpperCase()} ${cleanUrl(url)}`;

function inputUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

function load(path: string): HttpEntry[] {
  if (!existsSync(path)) return [];
  return JSON.parse(readFileSync(path, 'utf8')) as HttpEntry[];
}

function save(path: string, entries: Map<string, HttpEntry>): void {
  mkdirSync(dirname(path), { recursive: true });
  const sorted = [...entries.keys()].sort().map((k) => entries.get(k));
  writeFileSync(path, `${JSON.stringify(sorted, null, 2)}\n`);
}

function respond(entry: HttpEntry): Response {
  const text = typeof entry.body === 'string' ? entry.body : JSON.stringify(entry.body);
  return new Response(text, {
    status: entry.status,
    headers: { 'content-type': 'application/json' },
  });
}

function parseBody(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** Recorded entries per file path, shared by every replayFetch of one fixture in this process. */
const recorded = new Map<string, Map<string, HttpEntry>>();

function recordingFor(path: string): Map<string, HttpEntry> {
  const existing = recorded.get(path);
  if (existing) return existing;
  const fresh = new Map<string, HttpEntry>();
  recorded.set(path, fresh);
  return fresh;
}

/**
 * A fetch that serves `test/fixtures/http/<fixture>.json`. With RECORD=1 and LIVE=1 it performs the
 * real request and rewrites the fixture, keyed by method + URL without credential query parameters;
 * headers and secret query values are never stored. An unrecorded request rejects.
 */
export function replayFetch(fixture: string, opts: ReplayOptions = {}): typeof fetch {
  const path = `${opts.dir ?? HTTP_FIXTURES}${fixture}.json`;
  const record = opts.record ?? (process.env.RECORD === '1' && process.env.LIVE === '1');
  const live = opts.live ?? globalThis.fetch;
  const replay = record
    ? undefined
    : new Map(load(path).map((e) => [keyOf(e.method, e.url), e] as const));
  return async (input, init) => {
    const url = inputUrl(input);
    const method = init?.method ?? 'GET';
    const key = keyOf(method, url);
    if (!replay) {
      const response = await live(input, init);
      const entries = recordingFor(path);
      const body = parseBody(await response.clone().text());
      entries.set(key, {
        method: method.toUpperCase(),
        url: cleanUrl(url),
        status: response.status,
        body,
      });
      save(path, entries);
      return response;
    }
    const entry = replay.get(key);
    if (!entry) throw new Error(`No HTTP recording for ${key}. Re-record with RECORD=1 LIVE=1`);
    return respond(entry);
  };
}
