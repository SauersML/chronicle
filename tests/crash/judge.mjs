// Whether a store that was killed shows every acknowledged operation, and the one in flight whole or not at all.
import { apply, burstFaults, crowdFaults, difference, expected, fillerFaults, hash, observed } from './model.mjs';
import { replay } from './acks.mjs';

const sumOf = blob => (blob ? hash(blob) : 'missing');
export const lostBlobs = (store, model) => model.blobs.filter(one => sumOf(store.getBlob(one.hash)) !== one.sum).length;

export function judge(store, config) {
  const { model, inflight, skipped } = replay(config);
  const { shows, heads, found } = observed(store, config, inflight?.i);
  const recovered = store.recovery?.() ?? null;
  const without = difference(expected(model, inflight?.i), shows);
  let seen = model;
  let landed = null;
  if (without && inflight) {
    const id = found ?? { id: undefined, seq: undefined };
    const head = heads[inflight.op.on];
    const after = apply(model, inflight.op, { ...id, head, hash: 'in flight' });
    if (!difference(expected(after, inflight.i), shows)) { landed = { ...id, head }; seen = after; }
  }
  if (without && !landed) return { wrong: without };
  const low = Object.entries(model.branches).find(([name, { head }]) => name in heads && heads[name] < head);
  if (low) return { wrong: `branch ${low[0]} went back from sequence ${low[1].head} to ${heads[low[0]]}` };
  const blobs = lostBlobs(store, model);
  if (blobs) return { wrong: `${blobs} blobs are missing` };
  // The states of a crowd are not in `shows`, so a set in flight is looked for here.
  let crowd = crowdFaults(store, config, seen, skipped);
  if (crowd && inflight?.op.kind === 'tint' && !crowdFaults(store, config, apply(model, inflight.op, {}), skipped)) { crowd = null; landed = { head: heads[inflight.op.on] }; }
  const other = crowd ?? fillerFaults(store, config) ?? burstFaults(store, config, seen);
  return other ? { wrong: other } : { landed, recovered };
}
