import { AppError } from './errors.js';

export interface Amount {
  raw: string;
  formatted: string;
  decimals: number;
}

const DEFAULT_SIGNIFICANT = 12;

function trimZeros(fraction: string): string {
  return fraction.replace(/0+$/, '');
}

export function toAmount(raw: bigint, decimals: number): Amount {
  const negative = raw < 0n;
  const abs = negative ? -raw : raw;
  const base = 10n ** BigInt(decimals);
  const whole = (abs / base).toString();
  const fraction = trimZeros((abs % base).toString().padStart(decimals, '0'));
  const body = fraction === '' ? whole : `${whole}.${fraction}`;
  return { raw: raw.toString(), formatted: negative && abs !== 0n ? `-${body}` : body, decimals };
}

/**
 * Decimal string of numerator/denominator keeping `significant` significant digits.
 * Digits beyond that are truncated (rounded toward zero); no trailing zeros, no exponent.
 */
export function formatRatio(
  numerator: bigint,
  denominator: bigint,
  significant = DEFAULT_SIGNIFICANT,
): string {
  if (denominator === 0n) throw new RangeError('formatRatio: zero denominator');
  const negative = numerator < 0n !== denominator < 0n;
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  if (n === 0n) return '0';

  const whole = (n / d).toString();
  let remainder = n % d;
  let budget = whole === '0' ? significant : Math.max(0, significant - whole.length);
  let fraction = '';
  let started = whole !== '0';
  while (remainder !== 0n && budget > 0) {
    remainder *= 10n;
    const digit = remainder / d;
    remainder %= d;
    fraction += digit.toString();
    if (digit !== 0n) started = true;
    if (started) budget -= 1;
  }
  const trimmed = trimZeros(fraction);
  const body = trimmed === '' ? whole : `${whole}.${trimmed}`;
  return negative ? `-${body}` : body;
}

/** USD value of `raw`; null without a price or with a price that is NaN, negative or non-finite. */
export function usdValue(raw: bigint, decimals: number, price: number | null): number | null {
  if (price === null || !Number.isFinite(price) || price < 0) return null;
  return Number(toAmount(raw, decimals).formatted) * price;
}

const MAX_RAW_AMOUNT = 2n ** 128n; // QuoterV2 amounts are uint128-bounded in practice
const PLAIN_DECIMAL = /^\d+(\.\d+)?$/;

/** Throws INVALID_INPUT unless `value` is a plain decimal string (digits, optional fraction). */
export function assertPlainDecimal(value: string, field: string): void {
  if (PLAIN_DECIMAL.test(value)) return;
  throw new AppError(
    'INVALID_INPUT',
    `${field} must be a plain decimal number such as "1.5" (no sign, exponent, separator or spaces)`,
  );
}

/**
 * Raw units of a plain decimal string (digits with an optional fractional part; no sign, exponent,
 * separator, hex or whitespace). Throws INVALID_INPUT for malformed, zero, over-precise (more than
 * `decimals` decimal places) and too large (raw >= 2^128) values.
 */
export function parseAmount(value: string, decimals: number, field: string): bigint {
  assertPlainDecimal(value, field);
  const [whole = '', fraction = ''] = value.split('.');
  if (fraction.length > decimals) {
    throw new AppError(
      'INVALID_INPUT',
      `${field} has more than ${decimals} decimal places, which this token does not support`,
    );
  }
  const raw = BigInt(whole + fraction.padEnd(decimals, '0'));
  if (raw === 0n) throw new AppError('INVALID_INPUT', `${field} must be greater than zero`);
  if (raw >= MAX_RAW_AMOUNT) throw new AppError('INVALID_INPUT', `${field} is too large`);
  return raw;
}
