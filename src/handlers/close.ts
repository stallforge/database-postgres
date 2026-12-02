import { closeAll } from '../pool.ts';
import { guard } from './shared.ts';

// Rolls back every open transaction, ends every pool and answers how many pools were closed.
export const close = guard(async () => ({ closed: await closeAll() }));
