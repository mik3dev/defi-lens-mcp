import { describe, expect, it, vi } from 'vitest';
import { requestJson } from '../../../src/lib/http.js';
import { testContext } from '../../helpers/context.js';

const LIMITS = { timeoutMs: 1000, maxBodyBytes: 1000 };

describe('requestJson', () => {
  it('never follows redirects: a 30x would re-send headers to another host', async () => {
    const ctx = testContext({});
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    const patched = { ...ctx, fetch: fetchMock as unknown as typeof fetch };
    await requestJson(patched, 'https://example.test/x', { headers: { 'x-k': 'v' } }, LIMITS);
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.redirect).toBe('error');
  });
});
