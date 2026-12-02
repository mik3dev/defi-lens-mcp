import {
  type Abi,
  type AbiFunction,
  decodeFunctionData,
  encodeFunctionData,
  type Hex,
  parseAbiItem,
  toFunctionSelector,
  toFunctionSignature,
} from 'viem';
import { sanitizeText } from '../../lib/sanitize.js';
import type { AbiSource } from '../simulation/types.js';
import { buildArgs, capArgs } from './format.js';
import type { DecodedCall } from './types.js';

const MAX_SIGNATURE_LENGTH = 512;
const MAX_TEXT_LENGTH = 256;

export const selectorOf = (data: Hex): Hex => data.slice(0, 10).toLowerCase() as Hex;

function functionFor(abi: Abi, selector: Hex): AbiFunction | undefined {
  return abi.find((item): item is AbiFunction => {
    if (item.type !== 'function') return false;
    try {
      return toFunctionSelector(item).toLowerCase() === selector;
    } catch {
      return false; // a malformed item cannot match
    }
  });
}

/** True when `abi` declares a function with this 4-byte selector. */
export function abiHasSelector(abi: Abi, selector: Hex): boolean {
  return functionFor(abi, selector) !== undefined;
}

function decodeItem(
  item: AbiFunction,
  data: Hex,
  abiSource: AbiSource,
): { call: DecodedCall; values: readonly unknown[] } | null {
  try {
    const { args } = decodeFunctionData({ abi: [item], data });
    const values = args ?? [];
    const call: DecodedCall = {
      functionName: sanitizeText(item.name, MAX_TEXT_LENGTH),
      signature: sanitizeText(toFunctionSignature(item), MAX_SIGNATURE_LENGTH),
      args: capArgs(buildArgs(item.inputs, values)),
      abiSource,
    };
    return { call, values };
  } catch {
    return null;
  }
}

/** Decodes `data` with the function of `abi` its selector names; null when there is none or it fails. */
export function decodeWithAbi(abi: Abi, data: Hex, abiSource: AbiSource): DecodedCall | null {
  try {
    const item = functionFor(abi, selectorOf(data));
    return item ? (decodeItem(item, data, abiSource)?.call ?? null) : null;
  } catch {
    return null; // this source cannot decode: the caller falls through
  }
}

function roundTrips(item: AbiFunction, data: Hex, values: readonly unknown[]): boolean {
  try {
    const encoded = encodeFunctionData({ abi: [item], functionName: item.name, args: values });
    return encoded.toLowerCase() === data.toLowerCase();
  } catch {
    return false;
  }
}

function parseSignature(signature: string): AbiFunction | undefined {
  if (signature.length > MAX_SIGNATURE_LENGTH) return undefined;
  try {
    const item = parseAbiItem(`function ${signature}`);
    return item.type === 'function' ? item : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Decodes `data` with the first text signature that decodes it and re-encodes to the same bytes.
 * The round trip rejects vanity collisions, which share a selector but not the argument layout.
 */
export function decodeWithSignatures(signatures: string[], data: Hex): DecodedCall | null {
  for (const signature of signatures) {
    const item = parseSignature(signature);
    const decoded = item ? decodeItem(item, data, 'signature-db') : null;
    if (item && decoded && roundTrips(item, data, decoded.values)) return decoded.call;
  }
  return null;
}
