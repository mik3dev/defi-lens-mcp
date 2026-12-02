import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanUrl, replayFetch } from '../../helpers/replay-fetch.js';

const KEY = 'top-secret-value';
let dir: string;

beforeEach(() => {
  dir = `${mkdtempSync(join(tmpdir(), 'replay-'))}/`;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const live = vi.fn(
  async () =>
    new Response(JSON.stringify({ status: '1', result: 'ok' }), {
      status: 200,
      headers: { 'set-cookie': `session=${KEY}`, 'x-token': KEY },
    }),
);

describe('replayFetch', () => {
  it('drops credential query parameters from the key', () => {
    expect(cleanUrl(`https://a.test/p?b=2&apikey=${KEY}&a=1&token=${KEY}`)).toBe(
      'https://a.test/p?a=1&b=2',
    );
  });

  it('records without query keys or headers, then replays regardless of the key', async () => {
    const url = (key: string): string => `https://a.test/api?chainid=1&apikey=${key}`;
    const recorder = replayFetch('x', { dir, record: true, live: live as unknown as typeof fetch });
    const headers = { 'x-api-key': KEY, authorization: `Bearer ${KEY}` };
    await recorder(url(KEY), { headers });
    const stored = readFileSync(`${dir}x.json`, 'utf8');
    expect(stored).not.toContain(KEY);
    expect(stored).not.toContain('apikey');
    expect(stored).not.toContain('set-cookie');
    expect(JSON.parse(stored)).toEqual([
      {
        method: 'GET',
        url: 'https://a.test/api?chainid=1',
        status: 200,
        body: { status: '1', result: 'ok' },
      },
    ]);
    const replay = replayFetch('x', { dir, record: false });
    const response = await replay(url('another-key'));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: '1', result: 'ok' });
  });

  it('rejects a request with no recording', async () => {
    const recorder = replayFetch('y', { dir, record: true, live: live as unknown as typeof fetch });
    await recorder('https://a.test/one');
    const replay = replayFetch('y', { dir, record: false });
    await expect(replay('https://a.test/two')).rejects.toThrow(/No HTTP recording/);
  });
});
