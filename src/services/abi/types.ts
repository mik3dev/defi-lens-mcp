import type { Abi, Address } from 'viem';
import type { AbiSource } from '../simulation/types.js';

export interface DecodedArg {
  name: string;
  type: string;
  value: string;
}

export interface DecodedCall {
  functionName: string;
  signature: string;
  args: DecodedArg[];
  abiSource: AbiSource;
}

/** An ABI found by one source; `implementation` is the proxy target the source reports, if any. */
export interface AbiHit {
  abi: Abi;
  implementation?: Address;
}
