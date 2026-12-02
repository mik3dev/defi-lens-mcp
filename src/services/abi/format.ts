import { type AbiParameter, getAddress, isAddress, isHex } from 'viem';
import { sanitizeText } from '../../lib/sanitize.js';
import type { DecodedArg } from './types.js';

/** Serialized size cap of the `args` of one decoded call. */
export const ARGS_BYTE_CAP = 4096;
const MAX_STRING_LENGTH = 256;
const BYTES_SHOWN_CHARS = 66; // 0x + 32 bytes
// Room kept for the marker entry when arguments are dropped.
const MARKER_RESERVE = 128;

function formatBytes(value: string): string {
  if (value.length <= BYTES_SHOWN_CHARS) return value;
  return `${value.slice(0, BYTES_SHOWN_CHARS)}…(${(value.length - 2) / 2} bytes)`;
}

function formatString(value: string): string {
  if (isAddress(value, { strict: false })) return getAddress(value);
  if (isHex(value) && value.length % 2 === 0) return formatBytes(value);
  return sanitizeText(value, MAX_STRING_LENGTH);
}

/** Display form of one decoded value; every member of arrays and tuples is formatted the same way. */
export function formatArg(value: unknown): string {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') return formatString(value);
  if (Array.isArray(value)) return JSON.stringify(value.map(formatArg));
  if (value !== null && typeof value === 'object') {
    return JSON.stringify(
      Object.fromEntries(
        Object.entries(value).map(([k, v]) => [sanitizeText(k, MAX_STRING_LENGTH), formatArg(v)]),
      ),
    );
  }
  return sanitizeText(String(value), MAX_STRING_LENGTH);
}

/** Named, formatted arguments of a decoded call; unnamed parameters get an empty name. */
export function buildArgs(
  inputs: readonly AbiParameter[],
  values: readonly unknown[],
): DecodedArg[] {
  return inputs.map((input, i) => ({
    name: sanitizeText(input.name ?? '', MAX_STRING_LENGTH),
    type: sanitizeText(input.type, MAX_STRING_LENGTH),
    value: formatArg(values[i]),
  }));
}

const sizeOf = (arg: DecodedArg): number => JSON.stringify(arg).length;

/** Keeps arguments up to ARGS_BYTE_CAP; the rest become one `truncated` marker entry. */
export function capArgs(args: DecodedArg[]): DecodedArg[] {
  const total = args.reduce((sum, a) => sum + sizeOf(a), 0);
  if (total <= ARGS_BYTE_CAP) return args;
  const budget = ARGS_BYTE_CAP - MARKER_RESERVE;
  let used = 0;
  let count = 0;
  for (const arg of args) {
    used += sizeOf(arg);
    if (used > budget) break;
    count += 1;
  }
  const kept = args.slice(0, count);
  const dropped = args.length - kept.length;
  return [...kept, { name: '…', type: 'truncated', value: `${dropped} more arguments` }];
}
