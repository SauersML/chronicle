// The acknowledgement file: what the writer began, what returned, and the model that follows from it.
import { existsSync, readFileSync } from 'node:fs';
import { apply, choose, empty } from './model.mjs';

export const lines = config => existsSync(config.acks)
  ? readFileSync(config.acks, 'utf8').split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return {}; } }) : [];

/** The model after every acknowledged operation, the one in flight if any, and each step's model when `steps` asks. */
export function replay(config, { steps = false } = {}) {
  let model = empty(config.heavy);
  let next = 0;
  let begun = null;
  const models = [];
  const skipped = new Set();
  for (const line of lines(config)) {
    if (line.begin) begun = line.i;
    if (line.failed || line.lost) { next = line.i + 1; begun = null; skipped.add(line.i); }
    if (!line.ok) continue;
    model = apply(model, choose(config, line.i, model), line.ok);
    if (steps) models[line.i] = model;
    next = line.i + 1;
    begun = null;
  }
  return { model, next, models, skipped, inflight: begun === null ? null : { i: begun, op: choose(config, begun, model) } };
}
