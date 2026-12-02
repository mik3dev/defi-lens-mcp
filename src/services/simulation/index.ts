import type { AppContext } from '../../context.js';
import { AppError } from '../../lib/errors.js';
import { createRpcBackend } from './rpc.js';
import { createTenderlyBackend } from './tenderly.js';
import type { SimulationBackend } from './types.js';

const backends = new WeakMap<AppContext, SimulationBackend>();

function build(ctx: AppContext): SimulationBackend {
  if (ctx.config.simulationBackend === 'rpc') return createRpcBackend(ctx);
  if (!ctx.config.tenderly) {
    throw new AppError('SIMULATION_UNAVAILABLE', 'Tenderly credentials are not configured.');
  }
  return createTenderlyBackend(ctx);
}

/** The backend named by `config.simulationBackend`, built once per context. */
export function getBackend(ctx: AppContext): SimulationBackend {
  const cached = backends.get(ctx);
  if (cached) return cached;
  const backend = build(ctx);
  backends.set(ctx, backend);
  return backend;
}
