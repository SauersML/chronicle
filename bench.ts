import { ContextManager, AutobiographicalStrategy } from '../src/index.js';
import { heapStats } from 'bun:jsc';
import { execSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
const [,, phase, path] = process.argv;
const M = Number(process.env.MSGS ?? 285000), S = Number(process.env.SUMS ?? 17500), SB = Number(process.env.SBYTES ?? 15000), B = Number(process.env.BRANCHES ?? 8);
const mb = (n: number) => Math.round(n / 1e6);
const peak = () => mb(process.resourceUsage().maxRSS * (process.platform === 'linux' ? 1024 : 1));
const say = (label: string, t0?: number) => console.log(`BENCH ${phase} ${label}: ${t0 === undefined ? '' : Math.round(performance.now() - t0) + ' ms, '}rss ${mb(process.memoryUsage().rss)} MB, js heap ${mb(heapStats().heapSize)} MB, peak ${peak()} MB`);
const strategy = new AutobiographicalStrategy({ autoTickOnNewMessage: false, hierarchical: true } as never) as any;
const status = (key: string) => mb(Number(readFileSync('/proc/self/status', 'utf8').match(new RegExp(`${key}:\\s+(\\d+)`))![1]) * 1024);
/** The peak counts from here. */
const fromHere = () => { Bun.gc(true); writeFileSync('/proc/self/clear_refs', '5'); return status('VmRSS'); };
let t = performance.now();
const manager = await ContextManager.open({ path, strategy });
const store = manager.getStore() as any;
if (phase.startsWith('build')) {
  const word = 'lorem ipsum dolor sit amet consectetur ';
  manager.addMessage('user', [{ type: 'text', text: 'first' }], { channelId: 'c0' } as never);
  const tpl = store.getStateJson('messages')[0];
  strategy.pushSummary({ id: 'L1-s', level: 1, content: 'seed', tokens: 1, sourceLevel: 0, sourceIds: [tpl.id], sourceRange: { first: tpl.id, last: tpl.id }, created: 0 });
  const sid = strategy.summariesStateId;
  const base = BigInt(tpl.id); const ids: string[] = [];
  for (let i = 0; i < M; i += 5000) {
    const batch = [];
    for (let k = i; k < Math.min(M, i + 5000); k++) { const id = String(base + 1000n + BigInt(k)); ids.push(id); batch.push({ ...tpl, id, participant: k % 2 ? 'Claude' : 'user', timestamp: tpl.timestamp + k, metadata: { channelId: `c${k % 40}` }, content: [{ type: 'text', text: `m${k} ` + word.repeat(14) }] }); }
    store.appendManyToStateJson('messages', batch);
  }
  say('messages', t);
  const per = Math.floor(M / S); const body = word.repeat(Math.ceil(SB / word.length));
  for (let i = 0; i < S; i += 500) {
    const batch = [];
    for (let k = i; k < Math.min(S, i + 500); k++) { const src = ids.slice(k * per, (k + 1) * per); batch.push({ id: `L1-${k}`, level: 1, content: `s${k} ${body}`, tokens: SB / 4, sourceLevel: 0, sourceIds: src, sourceRange: { first: src[0], last: src[src.length - 1] }, created: 0 }); }
    store.appendManyToStateJson(sid, batch);
  }
  say('summaries', t);
  for (let b = 0; b < B; b++) {
    if (phase === 'build-indexed') for (const [f, k] of [['/timestamp', 'number'], ['/metadata/channelId', 'string'], ['/metadata/external/channelId', 'string']]) store.registerStateFieldIndex('messages', f, k);
    store.createBranch(`b${b}`); store.switchBranch(`b${b}`);
    store.appendToStateJson('messages', { ...tpl, id: String(base + 5000000n + BigInt(b)) });
  }
  store.close();
  for (const f of readdirSync(path)) { const s = statSync(`${path}/${f}`); if (s.isFile()) console.log('BENCH file', f, mb(s.size), 'MB'); }
} else if (phase === 'letgo') {
  say('open', t);
  const log = () => { store.sync(); return statSync(`${path}/records.log`).size; };
  const start = fromHere();
  const n = Number(process.env.N ?? 10), held = strategy.summaries.length, from = log();
  t = performance.now();
  if (process.env.BULK) { const seeds = new Set<string>(); for (let k = 0; k < n; k++) seeds.add(`L1-${1000 + k}`); strategy.unfold(seeds, () => undefined); }
  else for (let r = 0; r < n; r++) strategy.unfold(new Set([`L1-${1000 + r * 20}`]), () => undefined);
  say(`${n} let-gos`, t);
  console.log(`BENCH letgo peak: ${status('VmHWM') - start} MB above ${start} MB at the start`);
  Bun.gc(true); say('let-gos after gc, same job');
  await new Promise((resolve) => setTimeout(resolve, 0)); Bun.gc(true); say('let-gos after gc, next job');
  console.log(`BENCH letgo log grew ${((log() - from) / 1e6).toFixed(3)} MB, summaries ${held} -> ${strategy.summaries.length}, stored ${store.getStateLen(strategy.summariesStateId)}`);
  store.close();
} else {
  say('open', t);
  Bun.gc(true); say('open after gc');
  t = performance.now(); manager.queryMessages({}); say('messages view', t);
  Bun.gc(true); say('messages view after gc');
  const held = strategy.summaries;
  const start = fromHere();
  for (let r = 0; r < 5; r++) {
    // COLD: nothing of the log is left in the disk cache when the merge starts.
    if (process.env.COLD) { store.sync(); execSync("sync && echo 3 | sudo tee /proc/sys/vm/drop_caches > /dev/null"); }
    t = performance.now();
    const sources = held.slice(r * 6 + 1, r * 6 + 7);
    // What a merge asks of the store before it lands: the lineage check's copy of each source, and its parent.
    const lineage = strategy.readMergeLineage();
    for (const s of sources) if (lineage.get(s.id)?.id !== s.id) throw new Error('the check found no stored copy');
    strategy.parentedMergeSources(sources);
    for (const s of sources) strategy.setMergedInto(s, `L2-${r}`);
    say(`merge ${r}`, t);
    await new Promise((resolve) => setTimeout(resolve, 0)); // a real merge waits for the model, so each is its own job
  }
  console.log(`BENCH run merges peak: ${status('VmHWM') - start} MB above ${start} MB at the start`);
  Bun.gc(true); say('after merges gc');
  t = performance.now(); store.clearStateCaches?.(); say('state caches cleared', t);
  for (let r = 0; r < 20; r++) manager.addMessage('user', [{ type: 'text', text: 'x' }]);
  t = performance.now(); for (let r = 0; r < 5; r++) { manager.addMessage('user', [{ type: 'text', text: 'x' }]); store.sync(); } say('5 append+sync', t);
  t = performance.now(); const n = (manager as any).queryMessagesByChannel('c1', { limit: 5 }); say('first channel query', t);
  t = performance.now(); (manager as any).queryMessagesByChannel('c2', { limit: 5 }); say('second channel query', t);
}
