import type { Abi } from 'viem';
import { z } from 'zod/v4';

interface ParamShape {
  type: string;
  name?: string | undefined;
  components?: ParamShape[] | undefined;
}

const paramSchema: z.ZodType<ParamShape> = z.lazy(() =>
  z.looseObject({
    type: z.string().max(512),
    name: z.string().max(512).optional(),
    components: z.array(paramSchema).max(256).optional(),
  }),
);

const FUNCTION_LIKE = ['function', 'event', 'error'] as const;
const OTHER = ['constructor', 'fallback', 'receive'] as const;

const namedItem = z.looseObject({
  type: z.enum(FUNCTION_LIKE),
  name: z.string().min(1).max(512),
  inputs: z.array(paramSchema).max(256).default([]),
  outputs: z.array(paramSchema).max(256).optional(),
});
const unnamedItem = z.looseObject({
  type: z.enum(OTHER),
  inputs: z.array(paramSchema).max(256).optional(),
});

const MAX_ABI_ITEMS = 5000;

/** Shape check of an untrusted ABI: every item must be a well-formed function/event/error/etc. */
export const abiSchema = z.array(z.union([namedItem, unnamedItem])).max(MAX_ABI_ITEMS);

/** The ABI in `value`, or undefined when it is not a well-formed one. */
export function parseAbiValue(value: unknown): Abi | undefined {
  const parsed = abiSchema.safeParse(value);
  return parsed.success ? (parsed.data as unknown as Abi) : undefined;
}
