import { type Address, getAddress, type Hex } from 'viem';

/** Case-insensitive address comparison; a missing `a` never matches. */
export function sameAddress(a: string | null | undefined, b: string): boolean {
  return a != null && a.toLowerCase() === b.toLowerCase();
}

/** Checksummed address held in the low 20 bytes of an indexed topic. */
export function topicAddress(topic: Hex): Address {
  return getAddress(`0x${topic.slice(-40)}`);
}
