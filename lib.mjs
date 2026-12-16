import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
export const ROOT = process.env.GITHUB_WORKSPACE;
export const RECEIPT = '/kvunified:presentation-receipt', BASE = '/kvunified:presentation-leaf-base';
export async function load(build) {
  const dir = `${ROOT}/b/${build}`;
  const req = createRequire(`${dir}/package.json`);
  const chron = req('@animalabs/chronicle');
  return {
    cm: await import(pathToFileURL(`${dir}/dist/src/index.js`)),
    rec: await import(pathToFileURL(`${dir}/dist/src/adaptive/kv-unified-receipts.js`)),
    JsStore: chron.JsStore,
  };
}
const canon = (v) => Array.isArray(v) ? v.map(canon)
  : v instanceof Map ? canon([...v]) : v instanceof Set ? canon([...v])
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => [k, canon(v[k])])) : typeof v === 'bigint' ? String(v) : v;
export const sha = (v) => createHash('sha256').update(JSON.stringify(canon(v)) ?? 'undefined').digest('hex').slice(0, 12);
export const out = (label, v) => console.log(`RESULT ${label} ${typeof v === 'string' ? v : JSON.stringify(v)}`);
export const heard = [];
for (const k of ['error', 'warn']) console[k] = (...a) => { const l = a.map(String).join(' '); heard.push(l); appendFileSync(`${ROOT}/noise.log`, l + '\n'); };
// The host's default folding policy, its token scales divided by 25 to fit an 8,000-token window.
export const strategy = (cm) => new cm.AutobiographicalStrategy({
  adaptiveResolution: true, foldingStrategy: 'kv-unified', compressionModel: 'stub', targetChunkTokens: 400,
  summaryTargetTokens: 80, headWindowTokens: 300, recentWindowTokens: 1200, mergeThreshold: 4,
  autoTickOnNewMessage: false, minChunkCharsForLLM: 0,
  kvUnified: {
    policy: { alpha: 0.7, budgetLowRatio: 0.6, budgetHighRatio: 0.85, budgetUnderLambda: 1000, budgetOverLambda: 4000,
      cacheLambda: 1, cacheScale: 4000, cacheReadPrice: 0.1, cacheWritePrice: 2, continuityLambda: 1, continuityScale: 4000,
      continuityRecencyHalfLifeTokens: 4000, continuityRecencyFloor: 0.2, continuityStableHalfLife: 16, continuityStableFloor: 0.25 },
    tokenBucketSize: 200, continuityBucketSize: 200, fidelityBucketSize: 400, labelCeiling: 100000,
    adoptEpsilon: Number(process.env.EPS ?? 3000), treeifyNonContiguousSummaries: false, preserveGapBearingSummaries: false,
  },
});
export let minted = 0;
export const membrane = () => ({ complete: async (r) => {
  const n = sha([r.messages.length, r.messages.at(-2), minted++]);
  const text = `Memory ${n}: ` + Array.from({ length: 45 }, (_, i) => `m${n.slice(0, 4)}${i}`).join(' ');
  return { content: [{ type: 'text', text }], rawAssistantText: text, toolCalls: [], toolResults: [], stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 }, details: {}, raw: { response: {} } };
} });
export const say = (tag, n) => [{ type: 'text', text: `${tag} ${n}: ` + Array.from({ length: 70 }, (_, i) => `${tag}${n}x${i}`).join(' ') }];
export async function drain(m) { for (let i = 0; i < 400 && !m.isReady(); i++) await m.tick(); }
export async function openOn(L, store, ns) {
  const s = strategy(L.cm);
  const m = await L.cm.ContextManager.open({ store, strategy: s, membrane: membrane(), namespace: ns, ...(ns.endsWith('robin') ? { isolate: true } : {}) });
  return { m, s };
}
export const chainOf = (c) => ({ head: c.head, leaves: [...c.leaves].sort((a, b) => a[0] < b[0] ? -1 : 1), cache: c.cache, wire: c.wireReceipt });
export async function compile(m, maxTokens = 8000) {
  const r = await m.compile({ maxTokens, reserveForResponse: 0 }, undefined, { kvUnifiedImmutablePrefixHash: 'immutable-v1' });
  return r.messages.map((x) => JSON.stringify([x.participant, x.content.map((b) => b.text ?? b)])).join('\n');
}
let k = 0;
export async function turn({ m, s }, tag, n, hooks = {}) {
  m.addMessage('User', say(tag, n));
  const text = await compile(m, hooks.maxTokens);
  hooks.compiled?.(text);
  const id = `${tag}-${n}-${process.pid}-${k++}`;
  s.beginKvUnifiedSubmission({ submissionId: id, requestHash: `wire-${id}`, layoutHash: sha(text) });
  s.reportKvUnifiedAccepted({ submissionId: id, acceptedAt: Date.now(), wireReceipt: { requestHash: `wire-${id}`,
    markers: s.kvUnifiedPendingMarkerUnitIndices.map((_, ordinal) => ({ ordinal, prefixHash: `p-${ordinal}`, estimatedOffset: ordinal + 1 })) } });
  m.addMessage('Claude', say(tag + 'r', n));
  if (!hooks.noDrain) await drain(m);
  return text;
}
export const memory = ({ m, s }) => ({
  messages: sha(m.getAllMessages().map((x) => [x.id, x.participant, x.content])), messageCount: m.getAllMessages().length,
  summaries: sha(s.summaries), summaryCount: s.summaries.length, levels: JSON.stringify(s.summaries.reduce((o, e) => ({ ...o, ['L' + e.level]: (o['L' + e.level] ?? 0) + 1 }), {})),
  chunkRecords: sha(s.chunkRecords), chunkCount: s.chunkRecords.length,
  foldings: sha([...s.resolutions].filter(([, l]) => l > 0).sort()), foldedMessages: [...s.resolutions.values()].filter((l) => l > 0).length,
  pins: sha(s.pins), pinCount: s.pins.length, locks: sha([...s.locked].sort()), lockCount: s.locked.size, mergeQueue: sha(s.mergeQueue), counter: s.summaryIdCounter,
});
/** Every slot on every branch, by hash. Puts the store's branch back. */
export function slots(store) {
  const cur = store.currentBranch().name, all = {};
  for (const b of store.listBranches()) {
    store.switchBranch(b.name);
    for (const { id } of store.listStates()) all[`${b.name} | ${id}`] = sha(store.getStateJson(id));
  }
  store.switchBranch(cur);
  return all;
}
export const diff = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((x) => a[x] !== b[x]).map((x) => `${x}${a[x] === undefined ? ' (new)' : b[x] === undefined ? ' (gone)' : ''}`);
