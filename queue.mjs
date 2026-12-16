// A store stopped with merges waiting and chunks not yet summarized, taken up by another build.
//   queue.mjs stop <build> <dir>              leave a backlog in every namespace on every branch and stop; fails if a queue is empty
//   queue.mjs finish <build> <dir> <label>    open, compare with what the stop left, finish the work, check it, speak a turn, reopen
//   queue.mjs compare <dir> <dir> <label>     whether two finished copies of one stop hold the same tree
//   queue.mjs selftest                        the check must object to each kind of damage
import { readFileSync, writeFileSync } from 'node:fs';
import { load, strategy, membrane, say, turn, drain, compile, sha, out, slots, diff, RECEIPT } from './lib.mjs';
const [what, build, dir, label] = process.argv.slice(2);
const QUEUE = '/autobio:mergeQueue', NAMES = ['agents/wren', 'agents/robin'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const parentOf = (x) => x.parentId ?? x.mergedInto ?? null;
const ids = (c) => c.messages.map((x) => x.id);

async function open(L, store, ns) {
  const mode = { refuse: 0, hang: false, merging: false, hung: null, calls: 0, merges: [] }, stub = membrane(), s = strategy(L.cm);
  const run = s.executeMerge.bind(s);
  s.executeMerge = async (level, sourceIds, ...rest) => {
    const from = mode.calls; mode.merging = true;
    try { const wrote = await run(level, sourceIds, ...rest); mode.merges.push({ level, sourceIds: [...sourceIds], wrote, calls: mode.calls - from }); return wrote; } finally { mode.merging = false; }
  };
  const complete = async (r) => {
    mode.calls++;
    if (mode.hang) { mode.hung = mode.merging ? 'merge' : 'summary'; return new Promise(() => {}); }
    if (mode.merging && mode.refuse > 0) { mode.refuse--; return { ...(await stub.complete(r)), content: [], rawAssistantText: '', stopReason: 'refusal' }; }
    return stub.complete(r);
  };
  const m = await L.cm.ContextManager.open({ store, strategy: s, membrane: { complete }, namespace: ns, ...(ns.endsWith('robin') ? { isolate: true } : {}) });
  return { m, s, mode };
}
const read = ({ m, s }, store, ns) => JSON.parse(JSON.stringify({
  queue: s.mergeQueue, stored: store.getStateJson(ns + QUEUE) ?? [], queued: s.compressionQueue.map((i) => ids(s.chunks[i])), // the newest closed chunk is held back on purpose, so it is not here
  messages: Object.fromEntries(m.getAllMessages().map((x) => [x.id, sha([x.participant, x.content])])),
  summaries: s.summaries.map((x) => ({ id: x.id, level: x.level, sources: x.sourceIds, text: sha(x.content), parent: parentOf(x) })),
}));
const group = (q) => q.map((x) => [x.level, x.sourceIds]);

/** What is wrong with `now`, the finished store, given `was`, the stopped one. Empty when nothing is. */
function judge(was, now, did) {
  const bad = [], by = new Map(now.summaries.map((x) => [x.id, x]));
  for (const w of was.stored) {
    const made = now.summaries.filter((x) => x.level === w.level && same(x.sources, w.sourceIds)), name = `L${w.level} over ${w.sourceIds.join('+')}`;
    if (made.length !== 1) bad.push(`waiting merge ${made.length ? `done ${made.length} times` : 'lost'}: ${name}`);
    else if (w.sourceIds.some((id) => by.get(id)?.parent !== made[0].id)) bad.push(`a source does not point at its merge: ${name}`);
    const runs = did.merges.filter((x) => x.level === w.level && same(x.sourceIds, w.sourceIds) && x.calls > 0);
    if (runs.length !== 1 || runs[0].calls !== 1 || !runs[0].wrote) bad.push(`waiting merge asked for ${runs.reduce((n, x) => n + x.calls, 0)} times: ${name}`);
  }
  const owner = new Map();
  for (const x of now.summaries) for (const id of x.sources) { const k = `${x.level} ${id}`; if (owner.has(k)) bad.push(`${id} is under both ${owner.get(k)} and ${x.id}`); owner.set(k, x.id); }
  // A prompt can ask for the newest chunk, which is otherwise held back; no build remembers that over a restart.
  for (const c of was.queued) if (!was.askedFor?.includes(c.at(-1))) for (const id of c) if (!owner.has(`1 ${id}`)) bad.push(`waiting message ${id} has no summary`);
  for (const [id, h] of Object.entries(was.messages)) if (now.messages[id] !== h) bad.push(`message ${id} changed or gone`);
  if (Object.keys(now.messages).length !== Object.keys(was.messages).length) bad.push('the number of messages changed');
  for (const x of was.summaries) {
    const y = by.get(x.id);
    if (!y) bad.push(`summary ${x.id} gone`); else if (!same([x.level, x.sources, x.text], [y.level, y.sources, y.text])) bad.push(`summary ${x.id} changed`);
    else if (x.parent && y.parent !== x.parent) bad.push(`summary ${x.id} moved to another parent`);
  }
  if (now.queue.length || now.stored.length) bad.push(`${now.queue.length} merges still waiting (${now.stored.length} stored)`);
  if (now.queued.length) bad.push(`${now.queued.length} chunks still waiting`);
  const made = now.summaries.length - was.summaries.length;
  if (did.calls !== made) bad.push(`${did.calls} calls for ${made} new summaries`);
  return bad;
}
const pairs = (store) => store.listBranches().flatMap(({ name }) => NAMES.map((ns) => [name, ns]));
const tree = (r) => { const by = new Map(r.summaries.map((x) => [x.id, x])); const leaves = (x) => x.level === 1 ? x.sources : x.sources.flatMap((id) => leaves(by.get(id))); return r.summaries.map((x) => `L${x.level} ${[...leaves(x)].sort().join(',')}`).sort(); };

if (what === 'selftest') {
  const S = (id, level, sources, parent = null) => ({ id, level, sources, text: 't' + id, parent });
  const was = { stored: [{ level: 2, sourceIds: ['a', 'b'] }], queue: [], queued: [['3', '4']], messages: { 1: 'x', 2: 'y', 3: 'z', 4: 'w' }, summaries: [S('a', 1, ['1']), S('b', 1, ['2'])] };
  const fine = () => [structuredClone({ queue: [], stored: [], queued: [], messages: was.messages, summaries: [S('a', 1, ['1'], 'd'), S('b', 1, ['2'], 'd'), S('c', 1, ['3', '4']), S('d', 2, ['a', 'b'])] }), { calls: 2, merges: [{ level: 2, sourceIds: ['a', 'b'], wrote: true, calls: 1 }] }];
  const damage = {
    'merge lost': (n) => { n.summaries.pop(); }, 'merge done twice': (n) => { n.summaries.push(S('e', 2, ['a', 'b'])); }, 'merge paid twice': (n, d) => { d.merges.push(d.merges[0]); d.calls++; },
    'merge over other sources': (n) => { n.summaries[3].sources = ['a']; }, 'message changed': (n) => { n.messages[1] = 'q'; }, 'message gone': (n) => { delete n.messages[2]; }, 'summary changed': (n) => { n.summaries[0].text = 'q'; },
    'summary gone': (n) => { n.summaries.shift(); }, 'still queued': (n) => { n.stored = was.stored; }, 'chunk never summarized': (n) => { n.summaries.splice(2, 1); }, 'message summarized twice': (n) => { n.summaries.push(S('f', 1, ['4'])); },
    'source points elsewhere': (n) => { n.summaries[1].parent = null; },
  };
  const [n0, d0] = fine(), missed = Object.keys(damage).filter((k) => { const [n, d] = fine(); damage[k](n, d); return judge(was, n, d).length === 0; });
  out('selftest', { cleanStoreObjections: judge(was, n0, d0), kindsOfDamage: Object.keys(damage).length, notNoticed: missed });
  process.exit(missed.length || judge(was, n0, d0).length ? 1 : 0);
}
if (what === 'compare') {
  const [a, b] = [build, dir].map((d) => JSON.parse(readFileSync(`${d}.done.json`, 'utf8'))), keys = Object.keys(a), off = keys.filter((k) => !b[k] || !same(tree(a[k]), tree(b[k])));
  out(`${label} | same tree of summaries in both`, { pairs: keys.length, same: keys.length - off.length, differ: off.map((k) => { const x = new Set(tree(a[k])), y = new Set(b[k] ? tree(b[k]) : []); return `${k}: ${[...x].filter((t) => !y.has(t)).length} only in the first, ${[...y].filter((t) => !x.has(t)).length} only in the second`; }) });
  process.exit(0);
}
const L = await load(build), store = L.JsStore.open({ path: dir }), home = store.currentBranch().name;
if (what === 'stop') {
  const left = {}; let empty = 0, spoke = 0; const unspoken = [];
  for (const [branch, ns] of pairs(store)) {
    store.switchBranch(branch);
    const a = await open(L, store, ns), { m, s, mode } = a, tag = `w${branch.replace(/\W/g, '')}${ns.slice(7, 8)}`; let k = 0;
    const refused = branch === 'side' || branch === 'fork-a', robin = ns.endsWith('robin'); if (refused) mode.refuse = 4;
    // A prompt sent while work waits, so the receipt belongs to this moment.
    const speak = async () => { try { await turn(a, tag, 900 + k, { noDrain: true, maxTokens: 24000 }); spoke++; } catch (e) { unspoken.push(`${branch} ${ns}: ${e.message.slice(0, 160)}`); } };
    const tried = () => s.mergeQueue.some((x) => x.attempts > 0);
    const enough = (aim) => s.mergeQueue.length >= aim && s.compressionQueue.length > 0 && (!refused || tried());
    for (let round = 0; round < 8 && !enough(round < 5 ? 2 : 1); round++) {
      for (let i = 0; i < 24; i++) m.addMessage(i % 2 ? 'Claude' : 'User', say(tag, k++));
      if (!robin && round === 0) await speak();
      for (let i = 0; i < 60 && (refused ? !m.isReady() && !tried() : s.compressionQueue.length > 0) && !enough(round < 5 ? 2 : 1); i++) await m.tick();
    }
    if (robin) await speak();
    const mergeOut = robin && branch === 'fork-silent'; // here the call that is out when it stops is a merge's
    if (mergeOut) for (let i = 0; i < 80 && s.compressionQueue.length > 0; i++) await m.tick();
    const { queued } = read(a, store, ns), held = s.heldBackChunks(1);
    const askedFor = s.compressionQueue.filter((i) => held.has(i)).map((i) => s.chunks[i].messages.at(-1).id).filter((id) => s._demandedL1Chunks.has(id));
    if (robin) { mode.hang = true; m.tick().catch(() => {}); await new Promise((r) => setTimeout(r, 50)); } // stopped while a call is out
    const r = left[`${branch} ${ns}`] = { ...read(a, store, ns), queued, askedFor };
    if (!r.stored.length || (mergeOut ? mode.hung !== 'merge' : !r.queued.length) || (refused && !tried())) empty++;
    out(`stopped by ${build} | ${branch} ${ns}`, { mergesWaiting: r.stored.length, levels: r.stored.map((x) => x.level).join(','), triedBefore: r.stored.filter((x) => x.attempts > 0).length, storedAsInMemory: same(r.queue, r.stored), chunksWaiting: r.queued.length, onlyBecauseAPromptAsked: askedFor.length, callOut: mode.hung, receiptFormat: store.getStateJson(ns + RECEIPT)?.format ?? null });
    m.close();
  }
  // A branch made while merges wait carries them too.
  store.switchBranch('main'); store.createBranch('fork-waiting', 'main'); store.switchBranch('fork-waiting');
  for (const ns of NAMES) { const r = left[`fork-waiting ${ns}`] = structuredClone(left[`main ${ns}`]); r.stored = store.getStateJson(ns + QUEUE) ?? []; if (!r.stored.length) empty++; }
  store.switchBranch(home); store.sync(); store.close();
  writeFileSync(`${dir}.stop.json`, JSON.stringify(left));
  const all = Object.values(left);
  out(`stopped by ${build}`, { pairs: all.length, mergesWaiting: all.reduce((n, r) => n + r.stored.length, 0), chunksWaiting: all.reduce((n, r) => n + r.queued.length, 0), promptsSentWhileWaiting: spoke, promptsNotSent: unspoken, pairsWithNothingWaiting: empty });
  if (empty) { console.log('RESULT STOP: somewhere no merge or no chunk waits, or no refused merge does, so this would test nothing'); process.exit(3); }
  process.exit(0);
}
// finish
const was = JSON.parse(readFileSync(`${dir}.stop.json`, 'utf8')), done = {}, s0 = slots(store), t = { pairs: 0, queueReadTheSame: 0, chunksReadTheSame: 0, olderReadTheSame: 0 }, queueDiffers = [], bad = {}, extra = { waitingDone: 0, laterMerges: 0, newL1: 0, calls: 0 };
for (const [branch, ns] of pairs(store)) {
  store.switchBranch(branch); const key = `${branch} ${ns}`, w = was[key]; t.pairs++;
  try { const a = await open(L, store, ns), r = read(a, store, ns); a.m.close();
    if (same(r.queue, w.stored)) t.queueReadTheSame++; else queueDiffers.push(`${key}: ${JSON.stringify(group(w.stored))} -> ${JSON.stringify(group(r.queue))}`);
    if (same(r.queued, w.queued)) t.chunksReadTheSame++; else if (same(r.queued, w.queued.filter((c) => !w.askedFor.includes(c.at(-1))))) t.chunksTheSameButTheOneAskedFor = (t.chunksTheSameButTheOneAskedFor ?? 0) + 1; if (same([r.messages, r.summaries], [w.messages, w.summaries])) t.olderReadTheSame++;
  } catch (e) { bad[key] = [`REFUSED ${e.name}: ${e.message.slice(0, 300)}`]; }
}
store.switchBranch(home);
out(`${label} | ${build} opens`, { ...t, slotsChangedByOpening: diff(s0, slots(store)), queueDiffers });
let reopened = 0, spoke = 0; const unspoken = [];
for (const [branch, ns] of pairs(store)) {
  const key = `${branch} ${ns}`, w = was[key]; if (bad[key]) continue; store.switchBranch(branch);
  try {
    let a = await open(L, store, ns); await drain(a.m);
    const now = done[key] = read(a, store, ns), objections = judge(w, now, a.mode); if (objections.length) bad[key] = objections;
    const old = new Set(w.summaries.map((x) => x.id)), fresh = now.summaries.filter((x) => !old.has(x.id)), merges = fresh.filter((x) => x.level > 1).length;
    extra.waitingDone += w.stored.filter((q) => fresh.some((x) => x.level === q.level && same(x.sources, q.sourceIds))).length; extra.laterMerges += merges - w.stored.length; extra.newL1 += fresh.length - merges; extra.calls += a.mode.calls;
    a.m.close(); a = await open(L, store, ns); if (same(read(a, store, ns), now)) reopened++;
    try { await turn(a, 'z' + branch.replace(/\W/g, ''), 1); spoke++; } catch (e) { unspoken.push(`${key}: ${e.message.slice(0, 160)}`); }
    a.m.close();
  } catch (e) { bad[key] = [`FAILED ${e.name}: ${e.message.slice(0, 300)}`]; }
}
store.switchBranch(home); store.sync(); store.close();
writeFileSync(`${dir}.done.json`, JSON.stringify(done));
out(`${label} | ${build} finishes`, { mergesThatWaited: Object.values(was).reduce((n, r) => n + r.stored.length, 0), ...extra, pairsWithNoObjection: t.pairs - Object.keys(bad).length, reopenedTheSame: reopened, spokeATurnAfter: spoke, notSpoken: unspoken });
for (const [k, v] of Object.entries(bad)) out(`${label} | OBJECTION ${k}`, { count: v.length, first: v.slice(0, 4) });
