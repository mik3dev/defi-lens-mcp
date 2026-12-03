import { BaseError, HttpRequestError, RpcRequestError, TimeoutError } from 'viem';
import { describe, expect, it } from 'vitest';
import { AppError, clientMessage, redact, toAppError } from '../../../src/lib/errors.js';

const body = { method: 'eth_call' };
const url = 'https://h/v2/KEY';

describe('redact', () => {
  it('replaces secrets', () => {
    expect(redact('fail https://h/v2/SECRETKEY', ['SECRETKEY'])).toBe(
      'fail https://h/v2/[REDACTED]',
    );
  });
  it('skips empty secrets', () => {
    expect(redact('abc', [''])).toBe('abc');
  });
  it('handles overlapping secrets longest first', () => {
    expect(redact('token=abcdef', ['abc', 'abcdef'])).toBe('token=[REDACTED]');
  });
  it('replaces every occurrence', () => {
    expect(redact('k k', ['k'])).toBe('[REDACTED] [REDACTED]');
  });
});

describe('toAppError', () => {
  it('passes AppError through', () => {
    const e = new AppError('NOT_FOUND', 'x');
    expect(toAppError(e)).toBe(e);
    expect(toAppError(e)).toMatchObject({ code: 'NOT_FOUND', retryable: false });
  });
  it('maps viem TimeoutError', () => {
    expect(toAppError(new TimeoutError({ body, url }))).toMatchObject({
      code: 'UPSTREAM_TIMEOUT',
      retryable: true,
    });
  });
  it('maps nested viem TimeoutError', () => {
    const wrapped = new BaseError('wrapper', { cause: new TimeoutError({ body, url }) });
    expect(toAppError(wrapped)).toMatchObject({ code: 'UPSTREAM_TIMEOUT' });
  });
  it('strips line and paragraph separators from upstream text', () => {
    const e = toAppError(new BaseError('line\u2028one\u2029two\u0000end'));
    expect(e.message).toBe('lineonetwoend');
  });
  it('maps HTTP 429 as retryable', () => {
    expect(toAppError(new HttpRequestError({ url, status: 429 }))).toMatchObject({
      code: 'UPSTREAM_ERROR',
      retryable: true,
    });
  });
  it('maps HTTP 5xx as retryable', () => {
    expect(toAppError(new HttpRequestError({ url, status: 503 }))).toMatchObject({
      retryable: true,
    });
  });
  it('maps an unreachable upstream (no HTTP status) as retryable', () => {
    const cause = new TypeError('fetch failed');
    expect(toAppError(new HttpRequestError({ url, cause }))).toMatchObject({
      code: 'UPSTREAM_ERROR',
      retryable: true,
    });
  });
  it('maps a nested no-status HTTP error as retryable', () => {
    const inner = new HttpRequestError({ url, cause: new Error('ECONNRESET') });
    const wrapped = new BaseError('wrapper', { cause: inner });
    expect(toAppError(wrapped)).toMatchObject({ code: 'UPSTREAM_ERROR', retryable: true });
  });
  it('maps HTTP 4xx other than 429 as non-retryable', () => {
    expect(toAppError(new HttpRequestError({ url, status: 400 }))).toMatchObject({
      code: 'UPSTREAM_ERROR',
      retryable: false,
    });
  });
  it('maps generic viem RPC error with shortMessage', () => {
    const e = new RpcRequestError({
      body,
      url,
      error: { code: -32000, message: 'execution reverted' },
    });
    expect(toAppError(e)).toMatchObject({
      code: 'UPSTREAM_ERROR',
      retryable: false,
      message: e.shortMessage,
    });
  });
  it('maps a JSON-RPC error carried by an HTTP 429 or 5xx as retryable', () => {
    const rpc = (status: number) =>
      new RpcRequestError({ body, url, status, error: { code: 429, message: 'exceeded' } });
    expect(toAppError(rpc(429))).toMatchObject({ code: 'UPSTREAM_ERROR', retryable: true });
    expect(toAppError(rpc(503))).toMatchObject({ code: 'UPSTREAM_ERROR', retryable: true });
    expect(toAppError(rpc(400))).toMatchObject({ code: 'UPSTREAM_ERROR', retryable: false });
    const wrapped = new BaseError('wrapper', { cause: rpc(429) });
    expect(toAppError(wrapped)).toMatchObject({ code: 'UPSTREAM_ERROR', retryable: true });
  });
  it('sanitizes and bounds upstream messages', () => {
    const e = new BaseError(`bad\u0000\n${'x'.repeat(500)}`);
    const msg = toAppError(e).message;
    expect(msg).not.toMatch(/\p{C}/u);
    expect(msg.startsWith('badx')).toBe(true);
    expect(msg.length).toBeLessThanOrEqual(4000);
    expect(clientMessage(msg, []).length).toBeLessThanOrEqual(200);
    expect(toAppError(e).cause).toBe(e);
  });
  it('never splits a surrogate pair when capping for a client', () => {
    const msg = clientMessage(toAppError(new BaseError('\u{1F600}'.repeat(300))).message, []);
    expect(Array.from(msg)).toHaveLength(200);
    expect(msg).not.toMatch(/\p{Cs}/u);
  });
  it('clientMessage redacts before capping: no prefix of a straddling secret leaks', () => {
    const secret = 'SECRETKEY0123456789';
    for (const pad of [185, 190, 195, 199]) {
      const msg = clientMessage(toAppError(new BaseError(`${'x'.repeat(pad)}${secret}`)).message, [
        secret,
      ]);
      expect(msg.length).toBeLessThanOrEqual(200);
      expect(msg).not.toContain('SECRETKE'); // no 8-char prefix
    }
  });
  it('redacts a secret that control characters split', () => {
    const e = toAppError(new BaseError('url SECRET\u0000KEY end'));
    expect(clientMessage(e.message, ['SECRETKEY'])).toBe('url [REDACTED] end');
  });
  it('hides unknown errors', () => {
    expect(toAppError(new Error('boom https://h/v2/KEY'))).toMatchObject({
      code: 'INTERNAL',
      retryable: false,
      message: 'Internal error',
    });
    expect(toAppError('str')).toMatchObject({ code: 'INTERNAL' });
  });
});
