import type { Abi } from 'viem';
import { z } from 'zod/v4';

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const ELEMENTARY = /^([a-z]+)(\d*)((?:\[\d{0,9}\])*)$/;
const MAX_BITS = 256;
const MAX_BYTES = 32;
const BITS_STEP = 8;
const MAX_PARAMS = 256;
const MAX_ABI_ITEMS = 5000;

/** Strict Solidity ABI type: elementary types, `tuple`, with `[]` / `[k]` array suffixes. */
export function isAbiType(type: string): boolean {
  const m = ELEMENTARY.exec(type);
  if (!m) return false;
  const [, base = '', digits = ''] = m;
  const n = Number(digits);
  if (digits === '')
    return ['address', 'bool', 'string', 'bytes', 'tuple', 'int', 'uint'].includes(base);
  if (base === 'bytes') return n >= 1 && n <= MAX_BYTES;
  if (base === 'int' || base === 'uint') {
    return n >= BITS_STEP && n <= MAX_BITS && n % BITS_STEP === 0;
  }
  return false;
}

interface ParamShape {
  type: string;
  name?: string | undefined;
  components?: ParamShape[] | undefined;
}

const paramName = z.string().regex(/^$|^[A-Za-z_$][A-Za-z0-9_$]*$/);

const paramSchema: z.ZodType<ParamShape> = z.lazy(() =>
  z.looseObject({
    type: z.string().refine(isAbiType),
    name: paramName.optional(),
    components: z.array(paramSchema).max(MAX_PARAMS).optional(),
  }),
);

const params = z.array(paramSchema).max(MAX_PARAMS);

const namedItem = z.looseObject({
  type: z.enum(['function', 'event', 'error']),
  name: z.string().regex(IDENTIFIER),
  inputs: params.default([]),
  outputs: params.optional(),
});
const unnamedItem = z.looseObject({
  type: z.enum(['constructor', 'fallback', 'receive']),
  inputs: params.optional(),
});
const itemSchema = z.union([namedItem, unnamedItem]);

/**
 * The well-formed items of an untrusted ABI. Items whose name, parameter names or types are not
 * plain Solidity identifiers/types are dropped, so no text from the service reaches the output
 * unchecked. undefined when `value` is not an array or no item survives.
 */
export function parseAbiValue(value: unknown): Abi | undefined {
  if (!Array.isArray(value) || value.length > MAX_ABI_ITEMS) return undefined;
  const items = value.flatMap((raw) => {
    const parsed = itemSchema.safeParse(raw);
    return parsed.success ? [parsed.data] : [];
  });
  return items.length > 0 ? (items as unknown as Abi) : undefined;
}
