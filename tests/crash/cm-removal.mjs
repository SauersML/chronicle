// Kills a process while context-manager lets go of rows, before each of its store writes in turn, and again during
// the repair at the next open. Afterwards the memories must be those of a removal that never stopped, or, where the
// removal itself was not yet recorded, those from before it: node cm-removal.mjs <built context-manager>
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(process.argv[2]);
const load = async at => ({ root: at, ...(await import(pathToFileURL(join(at, 'dist/src/index.js')))), JsStore: createRequire(join(at, 'package.json'))('@animalabs/chronicle').JsStore });
const own = await load(root);
const { AutobiographicalStrategy, ContextManager, PassthroughStrategy, JsStore } = own;
const FOLDING = { compressionModel: 'mock', targetChunkTokens: 200, recentWindowTokens: 300, headWindowTokens: 0, mergeThreshold: 3 };
const text = value => ({ type: 'text', text: value });
let calls = 0;
const membrane = { complete: async () => ({ stopReason: 'end_turn', content: [text(`[summary ${++calls}] ${'mem '.repeat(400)}`)], usage: { input_tokens: 10, output_tokens: 10 } }) };
const open = (path, { build = own, config = {}, store } = {}) => build.ContextManager.open({ ...(store ? { store } : { path }), namespace: 'agent', strategy: new build.AutobiographicalStrategy({ ...FOLDING, ...config }), membrane });
const list = (cm, name) => cm.getStore().getStateJson(`agent/autobio:${name}`) ?? [];
const drain = async cm => { for (let i = 0; i < 3000 && !cm.isReady(); i++) await cm.tick(); if (!cm.isReady()) throw new Error('the folding never finished'); };
// A legacy window keeps what was folded of a message removed from it; every other way out lets go of it.
const MODES = {
  'presented, retractRows': { presented: true, lets: true, out: (cm, rows) => cm.retractRows(rows) },
  'presented, removeMessage': { presented: true, lets: true, single: true, out: (cm, rows) => { for (const row of rows) cm.removeMessage(row); } },
  'legacy, retractRows': { lets: true, out: (cm, rows) => cm.retractRows(rows) },
  'legacy, removeMessage': { single: true, out: (cm, rows) => { for (const row of rows) cm.removeMessage(row); } },
  // Hosts take out hundreds of rows in one call, which drops many summaries at once.
  'large, presented, retractRows': { presented: true, lets: true, count: 900, out: (cm, rows) => cm.retractRows(rows) },
};

// With --unreadable the stored chunk list begins with a record that has no rows, with --unreadable=middle it holds one there.
// A load leaves it out, so every later place in memory is one off the place in the store, and an edit by place would land on a neighbour.
const UNREADABLE = process.argv.find(one => one.startsWith('--unreadable'));
const readable = records => (UNREADABLE ? records.filter(one => one.sourceIds?.length) : records);
function addUnreadable(path) {
  if (!UNREADABLE) return;
  const store = JsStore.open({ path });
  try {
    const records = store.getStateJson('agent/autobio:chunks') ?? [];
    if (records.length < 2) throw new Error('premise: chunk records are stored');
    records.splice(UNREADABLE.endsWith('=middle') ? records.length >> 1 : 0, 0, { id: 'c-lost', note: 'no rows', sourceIds: [] });
    store.setStateJson('agent/autobio:chunks', records);
  } finally { store.close(); }
}
/** Broken on purpose: a load forgets that it left a record out. */
function forgetLeftOut() {
  const proto = AutobiographicalStrategy.prototype;
  const real = proto.asLoaded;
  if (typeof real !== 'function') throw new Error('premise: the strategy notes what a load leaves out');
  proto.asLoaded = function (...args) { const records = real.apply(this, args); this.recordsLeftOut = false; return records; };
}

/** The names of a store's calls that change it. */
const writesOf = Store => Object.getOwnPropertyNames(Store.prototype).filter(one => /^(set|append|edit|redact|tree(Set|Remove|Batch)|register|updateState|create(Branch|Empty)|switch|delete|compact|storeBlob)/.test(one) && one !== 'setAutoSnapshot');

/** From here on, every call that changes the store counts, and the one numbered `at` never happens: the process dies first. */
function dieBefore(at, countFile) {
  let made = 0;
  const order = [];
  for (const name of writesOf(JsStore)) {
    const real = JsStore.prototype[name];
    JsStore.prototype[name] = function (...args) {
      if (made++ === at) process.kill(process.pid, 'SIGKILL');
      order.push(`${name} ${typeof args[0] === 'string' ? args[0].replace(/^agent\//, '') : ''}`.trim());
      return real.apply(this, args);
    };
  }
  process.on('exit', () => writeFileSync(countFile, JSON.stringify({ made, order })));
  return () => made;
}

/** From here on, notes after every write how long the log is, and after which writes chronicle has synced it and saved its other files. */
function watchLog(path, file, done) {
  const wrote = [];
  for (const name of [...writesOf(JsStore), 'sync']) {
    const real = JsStore.prototype[name];
    JsStore.prototype[name] = function (...args) {
      // With all its writes made, it dies before it can sync them.
      if (name === 'sync' && done()) process.kill(process.pid, 'SIGKILL');
      const result = real.apply(this, args);
      wrote.push({ name: `${name} ${typeof args[0] === 'string' ? args[0].replace(/^agent\//, '') : ''}`.trim(), size: statSync(join(path, 'records.log')).size, saved: /^(sync|registerState|updateStateStrategy|createBranch.*|createEmptyBranch|switchBranch|deleteBranch)$/.test(name) });
      writeFileSync(file, JSON.stringify(wrote));
      return result;
    };
  }
}

/** Broken on purpose: the writes to the summaries wait until the chunk records are written, so the records say too early that it is done. */
function holdSummaries() {
  const waiting = [];
  const release = () => { for (const write of waiting.splice(0)) write(); };
  for (const name of writesOf(JsStore)) {
    const real = JsStore.prototype[name];
    JsStore.prototype[name] = function (...args) {
      if (/autobio:summaries$/.test(String(args[0])) && /^(set|edit|redact)/.test(name)) { waiting.push(() => real.apply(this, args)); return undefined; }
      if (/autobio:mergeQueue$/.test(String(args[0]))) release();
      return real.apply(this, args);
    };
  }
  return release;
}

const HOST = process.argv.includes('--host');
console.error = console.warn = () => {};
if (process.argv[3] === '--child') {
  const { path, mode, rows, at, during, count, toTheEnd, early, astray, watch, forgets } = JSON.parse(process.argv[4]);
  if (forgets) forgetLeftOut();
  if (during === 'two writers') await twoWriters(path, rows, at, count);
  let made;
  let release = () => {};
  // From before the open on: a call that throws, as registering a known state does, saves nothing.
  if (watch) watchLog(path, watch, () => made?.() === at);
  if (during === 'repair') { made = dieBefore(at, count); if (early) release = holdSummaries(); }
  const cm = await open(path);
  if (during === 'removal') { made = dieBefore(at, count); if (early) release = holdSummaries(); MODES[mode].out(cm, rows); }
  release();
  // The last kill comes after every write, before the close.
  if (toTheEnd && during !== 'folding' && at === made()) process.kill(process.pid, 'SIGKILL');
  if (during === 'folding') {
    made = dieBefore(at, count);
    if (astray) {
      // Broken on purpose: each mark lands one place beside its summary, as with a position from a list that has moved.
      const real = JsStore.prototype.editStateItem;
      JsStore.prototype.editStateItem = function (id, place, ...rest) { return real.call(this, id, /autobio:summaries$/.test(id) ? (place ? place - 1 : 1) : place, ...rest); };
    }
    try { await drain(cm); } catch (error) { if (!astray) throw error; }
    if (toTheEnd && at >= made()) process.kill(process.pid, 'SIGKILL');
  }
  cm.close();
  process.exit(0);
}

const base = mkdtempSync(join(tmpdir(), 'cm-crash-'));
process.on('exit', () => rmSync(base, { recursive: true, force: true }));
const problems = [];
const tally = {};
// A job that runs out of time has at least printed what it found by then.
let lastTold = Date.now();
const note = (name, detail) => {
  if (Date.now() - lastTold > 300_000) { lastTold = Date.now(); console.log(`so far, ${new Date().toISOString().slice(11, 19)}: ${JSON.stringify(Object.fromEntries(Object.entries(tally).filter(([one]) => /^(ok|BAD)/.test(one))))}${problems.length ? ` ${problems.at(-1)}` : ''}`); }
  tally[name] = (tally[name] ?? 0) + 1; if (name.startsWith('BAD') && problems.length < 40) problems.push(`${name}: ${detail}`); };

function child(path, { build = own, ...options }) {
  const count = join(base, 'count');
  rmSync(count, { force: true });
  const { signal, status, stderr } = spawnSync(process.execPath, [fileURLToPath(import.meta.url), build.root, '--child', JSON.stringify({ path, count, ...options })], { encoding: 'utf8', timeout: 60_000 });
  if (signal !== 'SIGKILL' && status !== 0) throw new Error(`the child failed (${signal ?? status}): ${stderr.slice(-400)}`);
  return { killed: signal === 'SIGKILL', ...(existsSync(count) ? JSON.parse(readFileSync(count, 'utf8')) : { made: null, order: [] }) };
}

const told = (summaries, chunks) => ({
  summaries: summaries.map(one => [one.id, one.level, one.sourceIds, one.parentId ?? one.mergedInto ?? null]),
  chunks: readable(chunks).map(one => [one.id, one.sourceIds, one.compressed, one.summaryId ?? null]),
});
const memories = cm => told(list(cm, 'summaries'), list(cm, 'chunks'));
const copyOf = (from, name) => { const copy = join(base, name); rmSync(copy, { recursive: true, force: true }); cpSync(from, copy, { recursive: true }); return copy; };

/** What is wrong inside one set of memories: a link to nothing, a row covered twice, two lists that disagree. */
function faults(cm, gone) {
  const found = [];
  const summaries = list(cm, 'summaries');
  const byId = new Map(summaries.map(one => [one.id, one]));
  if (byId.size !== summaries.length) found.push('a summary is stored twice');
  for (const one of summaries) {
    if (one.sourceIds.some(id => gone.includes(id))) found.push(`${one.id} still covers a removed row`);
    if (one.level > 1) for (const id of one.sourceIds) if (!byId.has(id)) found.push(`${one.id} is made of ${id}, which is gone`);
    const parent = one.parentId ?? one.mergedInto;
    if (parent && !byId.get(parent)?.sourceIds.includes(one.id)) found.push(`${one.id} names parent ${parent}, which doesn't hold it`);
  }
  const parents = new Map();
  for (const one of summaries) if (one.level > 1) for (const id of one.sourceIds) {
    if (parents.has(id)) found.push(`${id} is in both ${parents.get(id)} and ${one.id}`);
    parents.set(id, one.id);
  }
  const covered = new Set();
  for (const one of list(cm, 'chunks')) {
    if (one.sourceIds.some(id => gone.includes(id))) found.push(`${one.id} still holds a removed row`);
    if (one.summaryId && String(byId.get(one.summaryId)?.sourceIds) !== String(one.sourceIds)) found.push(`${one.id} and ${one.summaryId} cover different rows`);
    for (const id of one.sourceIds) { if (covered.has(id)) found.push(`row ${id} is in two chunks`); covered.add(id); }
  }
  return found;
}

async function look(path, gone, { settle = false, lets = true, host = HOST, build = own, config } = {}) {
  const cm = await open(path, { build, config });
  try {
    // removeMessage's doc leaves a removal that was cut short to this call, which a host makes.
    if (host && cm.windowMode() === 'presented') cm.retractAbsentRows();
    if (settle) await drain(cm);
    const has = new Set((cm.windowMode() === 'presented' ? cm.getPresentedMessages() : cm.getAllMessages()).map(one => one.id));
    const removed = gone.filter(id => !has.has(id));
    return { memories: memories(cm), removed: removed.length, faults: faults(cm, lets ? removed : []), rows: has.size, covered: list(cm, 'chunks').filter(one => one.compressed).flatMap(one => one.sourceIds).length };
  } finally { cm.close(); }
}

/** The same for two builds that fold the same rows into the same memories. */
const mark = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 12);

/** The stored summaries as they are on the disk, read from a copy so that nothing repairs them first. */
function stored(path) {
  const copy = join(base, 'as-left');
  rmSync(copy, { recursive: true, force: true });
  cpSync(path, copy, { recursive: true });
  const store = JsStore.open({ path: copy });
  try { return (store.getStateJson('agent/autobio:summaries') ?? []).map(one => ({ id: one.id, holds: mark([one.level, one.sourceIds, one.content]), parent: one.parentId ?? one.mergedInto ?? null })); } finally { store.close(); }
}

/** Every state of a store, each as a fingerprint of its whole value. */
function everything(path) {
  const store = JsStore.open({ path });
  try { return new Map(store.listStates().map(({ id }) => [id, mark((id.endsWith('autobio:chunks') ? readable(store.getStateJson(id) ?? []) : store.getStateJson(id)) ?? null)])); } finally { store.close(); }
}
/** The writes in the order they were made, with repeats counted. */
const inOrder = order => order.reduce((all, one) => { const last = all.at(-1); if (last?.[0] === one) last[1]++; else all.push([one, 1]); return all; }, []).map(([one, n]) => (n > 1 ? `${one} x${n}` : one)).join(', ');

// chronicle's index port saves records.idx only for a log over 1 MiB, and the stores here are smaller. --index fills them
// up first, so that every later start goes by a saved index and reads only what came after it. The filler comes before the
// rows: as the last thing written it would be all that the control cuts off, and nobody would miss it.
const INDEX = process.argv.includes('--index');
const fill = cm => { if (INDEX) for (let i = 0; i < 400; i++) cm.getStore().appendJson('zz-filler', { name: `zz-filler-${i}.`, pad: 'z'.repeat(4000) }); };
/** Proof that a start goes by the index: it doesn't notice a damaged early record, at which a start that reads the whole log refuses. */
function goesByIndex(path, label) {
  if (!INDEX) return;
  const size = existsSync(join(path, 'records.idx')) ? statSync(join(path, 'records.idx')).size : 0;
  const copy = join(base, 'damaged');
  const opens = change => {
    rmSync(copy, { recursive: true, force: true });
    cpSync(path, copy, { recursive: true });
    const log = readFileSync(join(copy, 'records.log'));
    const at = log.indexOf('zz-filler-0.');
    if (at === -1) throw new Error('premise: the filler is in the log');
    log[at + 3] ^= 1;
    writeFileSync(join(copy, 'records.log'), log);
    change();
    try { JsStore.open({ path: copy }).close(); return true; } catch { return false; }
  };
  const [withIt, without] = [opens(() => {}), opens(() => rmSync(join(copy, 'records.idx'), { force: true }))];
  if (size && withIt && !without) note(`${label}: a start goes by the saved records.idx`, '');
  else note('BAD premise: a start does not go by a saved records.idx', `${label}: ${size} bytes, the damaged log ${withIt ? 'opens' : 'refuses'} with it and ${without ? 'opens' : 'refuses'} without`);
}

/** How many summaries a merged one is made of without naming it as their parent. */
const unmarked = ({ summaries }) => { const parent = new Map(summaries.map(([id, , , up]) => [id, up])); return summaries.filter(([, level]) => level > 1).flatMap(([id, , from]) => from.filter(one => parent.get(one) !== id)).length; };

/** The first stored summary that isn't what it is at the end, but for a mark still to come, or null. */
function overwritten(now, end) {
  const wrong = now.find(one => { const last = end.get(one.id); return !last || last.holds !== one.holds || (one.parent && one.parent !== last.parent); });
  if (wrong) return wrong.id;
  if (new Set(now.map(one => one.id)).size !== now.length) return 'one is there twice';
  // Folding only adds at the end, so what is there must be the first part of the final list, in its order.
  const order = [...end.keys()];
  return now.find((one, i) => one.id !== order[i])?.id ?? null;
}

// Folding writes a merged summary first and then marks each of its sources, so it is killed before each of its writes too.
async function merges() {
  const start = join(base, 'unfolded');
  const cm = await open(start);
  fill(cm);
  cm.presentRows([]);
  for (let i = 0; i < 60; i++) cm.presentRows([cm.addMessage(i % 2 ? 'Claude' : 'User', [text(`TAG${i} ${'word '.repeat(60)}`)])]);
  cm.close();
  goesByIndex(start, 'merges');
  const fresh = () => { const copy = join(base, 'folding'); rmSync(copy, { recursive: true, force: true }); cpSync(start, copy, { recursive: true }); return copy; };
  const path = fresh();
  const { made, order } = child(path, { mode: 'presented, retractRows', rows: [], at: -1, during: 'folding' });
  const end = new Map(stored(path).map(one => [one.id, one]));
  const left = createHash('sha256');
  const whole = await look(path, []);
  const merged = whole.memories.summaries.filter(([, level]) => level > 1).length;
  if (!merged) throw new Error('premise: the folding merges');
  if (whole.faults.length) note('BAD folding that nothing stops leaves faults', String(whole.faults.slice(0, 3)));
  note(`folding 60 rows: ${made} store writes, ${merged} merged summaries, ${unmarked(whole.memories)} sources without their mark, memories ${mark(whole.memories)}`, '');
  if (process.argv.includes('--control')) {
    const mark1 = order.indexOf('editStateItem autobio:summaries');
    let missed = 0;
    for (let at = mark1; at <= made; at++) {
      const copy = fresh();
      if (!child(copy, { mode: 'presented, retractRows', rows: [], at, during: 'folding', astray: true, toTheEnd: true }).killed) { note('BAD the kill never came', `marks astray ${at}`); continue; }
      const found = overwritten(stored(copy), end);
      note(at === mark1 ? (found ? 'BAD a fault was reported before any mark went astray' : 'marks astray, killed before the first: nothing found, as it should be') : `marks astray, killed after the first: ${found ? 'caught' : 'not caught'}`, found);
      if (at > mark1 && !found) missed++;
    }
    if (missed || mark1 < 0) note('BAD marks astray were not caught, so this test proves too little', `${missed} of ${made - mark1}`);
    return;
  }
  const step = Math.max(1, made / 250);
  for (let n = 0; n < made; n += step) for (const again of [null, 0, 2]) {
    const at = Math.floor(n);
    const copy = fresh();
    if (!child(copy, { mode: 'presented, retractRows', rows: [], at, during: 'folding' }).killed) { note('BAD the kill never came', `folding ${at}`); continue; }
    if (again === null) {
      // Each entry must already be what it is at the end, but for a mark still to come: a mark at a wrong place would replace a neighbour.
      const now = stored(copy);
      left.update(JSON.stringify([at, now]));
      const wrong = overwritten(now, end);
      if (wrong) note('BAD a stored summary was overwritten', `folding, killed before write ${at}: ${wrong}`);
      else if (now.some(one => one.parent) && unmarked({ summaries: now.map(one => [one.id, 0, [], one.parent]) }) === 0) note('kills with some marks made', '');
    }
    if (again !== null && !child(copy, { mode: 'presented, retractRows', rows: [], at: again, during: 'repair' }).killed) continue;
    const where = `folding, killed before write ${at} of ${made}${again !== null ? ` and again before write ${again} of the next open` : ''}`;
    try {
      const after = await look(copy, []);
      if (after.faults.length) note('BAD the memories disagree', `${where}: ${after.faults.slice(0, 3).join('; ')}`);
      if (unmarked(after.memories)) note('after the next open, a source is still without its mark in the store', where);
      const done = await look(copy, [], { settle: true });
      if (done.faults.length) note('BAD folding on from there leaves faults', `${where}: ${done.faults.slice(0, 3).join('; ')}`);
      else if (done.rows !== whole.rows || done.covered !== whole.covered) note('BAD rows are missing', `${where}: ${done.rows} of ${whole.rows} rows, ${done.covered} of ${whole.covered} folded`);
      else note(same(done.memories, whole.memories) ? 'ok, folded on to the same memories' : 'ok, folded on to other summaries over the same rows', where);
    } catch (error) { note('BAD the store does not open or fold', `${where}: ${error.message.slice(0, 300)}`); }
  }
  note(`what each kill left on the disk, as one fingerprint: ${left.digest('hex').slice(0, 12)}`, '');
}

// --only=small or --only=large takes the cases of 60 or of 900 rows, and --part=2/4 every fourth kill from the second on.
const only = process.argv.find(one => one.startsWith('--only='))?.slice(7);
const [part, parts] = (process.argv.find(one => one.startsWith('--part='))?.slice(7) ?? '1/1').split('/').map(Number);

const same = (one, other) => JSON.stringify(one) === JSON.stringify(other);
const LISTS = /autobio:(summaries|chunks|mergeQueue)$/;

/** Runs `work` while `each` stands in for every write to the lists, by its name, its number and the real call. */
async function between(build, each, work) {
  const proto = build.JsStore.prototype;
  const real = Object.fromEntries(writesOf(build.JsStore).map(name => [name, proto[name]]));
  let n = 0;
  for (const [name, call] of Object.entries(real)) proto[name] = function (...args) { return LISTS.test(String(args[0])) ? each(`${name} ${args[0]}`, n++, () => call.apply(this, args)) : call.apply(this, args); };
  try { return await work(); } finally { Object.assign(proto, real); }
}
/** The writes one start makes to the lists, by either build. */
async function writesAtStart(path, build) {
  const wrote = [];
  await between(build, (name, _, write) => { wrote.push(name); return write(); }, async () => (await open(path, { build })).close());
  return wrote;
}
const repairsOf = async (path, build) => inOrder(await writesAtStart(path, build));
/** Broken on purpose: the start doesn't look for a removal that was recorded and not finished. */
async function unfinished(work) {
  const proto = AutobiographicalStrategy.prototype;
  const real = ['releaseRowsThatLeft', 'demoteSplitSummaries'].map(name => [name, proto[name]]);
  if (real.some(([, call]) => typeof call !== 'function')) throw new Error('premise: the start has the two steps that finish a let-go');
  for (const [name] of real) proto[name] = () => {};
  try { return await work(); } finally { for (const [name, call] of real) proto[name] = call; }
}

/**
 * A second context manager on the same store takes out a row whose summary is merged already, which moves the places
 * of the summaries after it. Then the first one, which hasn't heard of it, merges what waits in its queue.
 */
async function twoWriters(path, rows, at, count) {
  const store = JsStore.open({ path });
  const [first, second] = [await open(null, { store }), await open(null, { store })];
  second.retractRows(rows);
  dieBefore(at, count);
  await drain(first);
  for (const one of [first, second, store]) one.close();
  process.exit(0);
}

/**
 * A write of a let-go throws while the process lives on, refused or landed, and where the store can't be read right after it
 * either. More let-gos follow. Then memory must be what the store holds, no entry may lie over another, and a start by
 * either build must reach what the same let-gos reach when nothing throws.
 */
async function throwing(builds, folded, rows, more) {
  const lets = [rows, ...more];
  const gone = lets.flat();
  const records = path => { const store = JsStore.open({ path: copyOf(path, 'as-left') }); try { return readable(store.getStateJson('agent/autobio:chunks') ?? []); } finally { store.close(); } };
  const known = new Map(stored(folded).map(one => [one.id, one.holds]));
  const rowsOf = new Map(records(folded).map(one => [one.id, one.sourceIds]));
  /** The first stored entry that isn't its old self, less the rows taken out, or null. `grown` allows new ones. */
  const astray = (path, grown = false) => {
    const [summaries, chunks] = [stored(path), records(path)];
    for (const all of [summaries, chunks]) if (new Set(all.map(one => one.id)).size !== all.length) return 'one is there twice';
    const isOld = (map, one) => map.has(one.id) || !grown;
    return summaries.find(one => isOld(known, one) && known.get(one.id) !== one.holds)?.id
      ?? chunks.find(one => isOld(rowsOf, one) && !same(one.sourceIds, rowsOf.get(one.id)?.filter(id => one.sourceIds.includes(id) || !gone.includes(id))))?.id ?? null;
  };
  const run = async (at, { lands, blind } = {}, broken) => {
    const path = copyOf(folded, 'throwing');
    const strategy = new AutobiographicalStrategy(FOLDING);
    if (broken === 'forgets') { const real = strategy.asLoaded; strategy.asLoaded = function (...args) { const loaded = real.apply(this, args); this.recordsLeftOut = false; return loaded; }; }
    const cm = await ContextManager.open({ path, namespace: 'agent', strategy, membrane });
    if (typeof strategy.stillHeldAsStored !== 'function') throw new Error('premise: the strategy knows whether it holds a list as stored');
    if (broken === 'believes') strategy.stillHeldAsStored = () => true;
    const order = [];
    let [turn, threw, deaf, thrown] = [0, null, false, 0];
    const read = JsStore.prototype.getStateJson;
    JsStore.prototype.getStateJson = function (...args) { if (deaf && LISTS.test(String(args[0]))) throw new Error('zz the list cannot be read'); return read.apply(this, args); };
    try {
      await between(own, (name, n, write) => {
        order.push(name.replace('agent/', ''));
        if (n !== at) return write();
        threw = turn;
        if (lands) write();
        deaf = Boolean(blind);
        throw new Error(`zz write ${n} threw`);
      }, async () => {
        for (; turn < lets.length; turn++) {
          try { cm.retractRows(lets[turn]); } catch { thrown++; }
          deaf = false;
          await new Promise(done => setImmediate(done));
        }
      });
    } finally { JsStore.prototype.getStateJson = read; }
    const [held, kept] = [told(strategy.summaries, strategy.chunkRecords), memories(cm)];
    cm.close();
    return { path, order, threw, thrown, held, kept };
  };
  /** Where two saved lists differ, the first few places. */
  const differences = (one, other) => {
    const found = [];
    const walk = (a, b, where) => {
      if (found.length > 11 || same(a, b)) return;
      if (a && b && typeof a === 'object' && typeof b === 'object') { for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) walk(a[key], b[key], `${where}/${key}`); return; }
      found.push(`${where}: ${String(JSON.stringify(a)).slice(0, 90)} and not ${String(JSON.stringify(b)).slice(0, 90)}`);
    };
    // Entries are compared by their id, and the order they stand in apart from that.
    const byId = value => (Array.isArray(value) && value.length && value.every(entry => entry?.id) ? { order: value.map(entry => entry.id).join(' '), ...Object.fromEntries(value.map(entry => [entry.id, entry])) } : value);
    const named = lists => Object.fromEntries(Object.entries(lists).map(([list, value]) => [list, byId(value)]));
    walk(named(one), named(other), '');
    return found.join('; ') || 'only in how they are written down';
  };
  const started = async (path, build) => {
    const copy = copyOf(path, 'started');
    const after = await look(copy, gone, { host: false, build });
    const marks = [...everything(copy)].filter(([id]) => LISTS.test(id) && !id.endsWith('mergeQueue')).sort();
    const store = JsStore.open({ path: copy }), raw = {};
    try { for (const { id } of store.listStates()) if (LISTS.test(id)) raw[id.split(':').at(-1)] = id.endsWith('chunks') ? readable(store.getStateJson(id) ?? []) : store.getStateJson(id); } finally { store.close(); }
    // The waiting merges have to be the same ones. In which order they wait is said apart: it decides only which one is made first.
    const waiting = (raw.mergeQueue ?? []).map(one => JSON.stringify(one)), lists = JSON.stringify([marks, [...waiting].sort()]);
    const done = await look(copy, gone, { host: false, build, settle: true });
    return { after, lists, waiting, raw, faults: [...after.faults, ...done.faults] };
  };

  const whole = await run(-1);
  const made = whole.order.length;
  note(`throws: three let-gos one after the other make ${made} writes to the lists: ${inOrder(whole.order)}`, '');
  const ends = [];
  for (const [, build] of builds) ends.push(await started(whole.path, build));
  if (ends[0].after.removed !== gone.length) throw new Error('premise: all rows are taken out');
  if (astray(whole.path) || !same(whole.held, whole.kept) || ends.some(one => one.faults.length)) note('BAD let-gos in which nothing throws leave faults', `${astray(whole.path)} ${same(whole.held, whole.kept)} ${ends.map(one => one.faults.slice(0, 2))}`);

  const judge = async (one, where, say) => {
    try {
      if (one.thrown) say('throws: the caller hears of it', where);
      const wrong = astray(one.path);
      if (wrong) say('BAD an entry was written over another', `${where}: ${wrong}`);
      // The last let-go has no later one that finishes it: that is left to the next start.
      if (one.threw < lets.length - 1) {
        if (!same(one.held, one.kept)) say('BAD memory and store differ although another let-go followed', where);
        say(same(one.kept, whole.kept) ? 'ok, throws: the next let-go already finished it' : 'throws: the next start finishes it', where);
      }
      for (const [i, [who, build]] of builds.entries()) {
        const { after, lists, waiting, raw, faults: found } = await started(one.path, build);
        const here = `${where}, then started by ${who}`;
        if (found.length) say('BAD the memories disagree', `${here}: ${found.slice(0, 3).join('; ')}`);
        if (after.rows !== ends[i].after.rows) say('BAD rows are missing', `${here}: ${after.rows} of ${ends[i].after.rows}`);
        if (after.removed !== gone.length || lists !== ends[i].lists) say('BAD other lists than when nothing throws', `${here}: ${after.removed} of ${gone.length} rows out, ${after.memories.summaries.length} of ${ends[i].after.memories.summaries.length} summaries, ${after.memories.chunks.length} of ${ends[i].after.memories.chunks.length} records. ${differences(raw, ends[i].raw)}`);
        else say(same(waiting, ends[i].waiting) ? 'ok, throws: the same lists as when nothing throws' : 'ok, throws: the same lists, but the waiting merges stand in another order', here);
      }
    } catch (error) { say('BAD the store does not open or fold', `${where}: ${error.message.slice(0, 300)}`); }
  };
  const KINDS = { refused: {}, landed: { lands: true }, 'refused, and the list unreadable after it': { blind: true }, 'landed, and the list unreadable after it': { lands: true, blind: true } };
  let caught = 0;
  const just = process.argv.find(one => one.startsWith('--at='))?.slice(5);
  for (let at = 0; at < made; at++) if (!just || just.split(',').includes(String(at))) for (const [kind, how] of Object.entries(KINDS)) {
    const where = `throws: write ${at} of ${made} (${whole.order[at]}) ${kind}`;
    const one = await run(at, how);
    if (one.threw === null) { note('BAD the throw never came', where); continue; }
    await judge(one, where, note);
    const broken = await run(at, how, 'believes');
    const heard = [];
    await judge(broken, where, name => heard.push(name));
    if (heard.some(name => name.startsWith('BAD'))) caught++;
  }
  note(caught ? `control, a strategy that takes its lists for the store's after a throw: caught at ${caught} of ${made * 4} throws` : 'BAD the control, a strategy that takes its lists for the store\'s after a throw, was never caught', '');

  if (!UNREADABLE) return;
  const heard = [];
  await judge(await run(-1, {}, 'forgets'), 'forgets', name => heard.push(name));
  note(heard.some(name => name.startsWith('BAD')) ? 'control, let-gos after a load that forgets what it left out: caught' : 'BAD the control, let-gos after a load that forgets what it left out, was not caught', '');
  // Folding on, with no let-go before it, marks records while the unreadable one is still in the list.
  const path = copyOf(folded, 'folding-on');
  const cm = await open(path);
  for (let i = 0; i < 12; i++) cm.presentRows([cm.addMessage(i % 2 ? 'Claude' : 'User', [text(`LATER${i} ${'word '.repeat(60)}`)])]);
  await drain(cm);
  const found = faults(cm, []);
  const there = list(cm, 'chunks').some(one => one.id === 'c-lost');
  cm.close();
  const wrong = astray(path, true);
  if (records(path).length <= rowsOf.size) note('BAD premise: folding on adds chunk records', '');
  note(found.length || wrong ? 'BAD folding on past an unreadable record leaves faults' : `ok, folding on past an unreadable record, which is ${there ? 'still there' : 'gone'} after it`, `${wrong} ${found.slice(0, 3)}`);
}

/**
 * Every write of one let-go, by the three ways into it: a retraction, a start after the rows left unheard, and a start
 * after a row was presented again elsewhere. The process dies before each write and after the last. Then this build
 * and the one a host would go back to (--back=) each do the next start, killed before each of its own writes too, and
 * must reach what a let-go that never stopped reaches, without the call a host makes after it.
 */
async function steps() {
  const at = process.argv.find(one => one.startsWith('--back='))?.slice(7);
  if (!at) throw new Error('premise: --back=<the built context-manager to go back to>');
  const back = await load(resolve(at));
  const builds = [['this build', own], ['the build to go back to', back]];
  const mode = 'presented, retractRows';
  const cutsOnly = process.argv.includes('--cuts');
  // The control starts with the repairs off (report, audit-only), so what a kill left stays, and the test must say so.
  const control = process.argv.includes('--control');
  const plainly = async (path, work) => { const cm = await ContextManager.open({ path, namespace: 'agent', strategy: new PassthroughStrategy() }); try { work(cm); } finally { cm.close(); } };

  // Rows fold until a merge waits in the queue, which is where the store is left.
  const folded = join(base, 'steps');
  const cm = await open(folded);
  fill(cm);
  cm.presentRows([]);
  const ids = [];
  const add = () => { ids.push(cm.addMessage(ids.length % 2 ? 'Claude' : 'User', [text(`TAG${ids.length} ${'word '.repeat(60)}`)])); cm.presentRows([ids.at(-1)]); };
  for (let i = 0; i < 60; i++) add();
  await drain(cm);
  const waits = () => list(cm, 'mergeQueue').length > 0;
  for (let i = 0; i < 100 && !waits(); i++) { add(); for (let n = 0; n < 30 && !waits() && !cm.isReady(); n++) await cm.tick(); }
  if (!waits()) throw new Error('premise: a merge waits in the queue');
  const summaries = list(cm, 'summaries');
  const queued = list(cm, 'mergeQueue')[0].sourceIds;
  cm.close();
  addUnreadable(folded);
  goesByIndex(folded, 'steps');
  const up = one => one.parentId ?? one.mergedInto;
  const row = id => { const one = summaries.find(({ id: other }) => other === id); return one.level === 1 ? one.sourceIds[0] : row(one.sourceIds[0]); };
  const low = summaries.filter(one => one.level === 1);
  const under = low.find(one => one.sourceIds.includes(ids[4]));
  const far = low.find(one => up(one) && up(one) !== up(under) && one.sourceIds.length > 1);
  if (!up(under) || under.sourceIds.length < 2 || !far) throw new Error('premise: two merged summaries of several rows, apart');
  // One record keeps a row, one keeps none, and the waiting merge loses a source.
  const rows = [ids[4], ...far.sourceIds, row(queued[0])];
  // Two more let-gos for throwing(): one row of the last summary, and all rows of one in between.
  const rest = low.filter(one => !one.sourceIds.some(id => rows.includes(id)));
  const more = [[rest.at(-1).sourceIds[0]], rest[rest.length >> 1].sourceIds];
  note(`steps: ${ids.length} rows folded into ${summaries.length} summaries, a merge of ${queued.length} waits`, '');

  if (process.argv.includes('--throws')) return throwing(builds, folded, rows, more);

  const left = copyOf(folded, 'rows-left');
  await plainly(left, plain => plain.retractRows(rows));
  const again = copyOf(folded, 'presented-again');
  await plainly(again, plain => { plain.retractRows([ids[4]], { undone: true }); plain.presentRows([ids[4]]); });
  for (const [label, from, gone, during] of [['a retraction', folded, rows, 'removal'], ['a start after rows left', left, rows, 'repair'], ['a start after a row was presented again', again, [], 'repair']]) {
    const path = copyOf(from, 'whole');
    const { made, order } = child(path, { mode, rows: gone, at: -1, during });
    const lists = order.filter(one => LISTS.test(one));
    note(`${label}: ${made} store writes: ${inOrder(order)}`, '');
    if (!lists.length) throw new Error(`premise: ${label} lets go of summaries`);
    const count = name => lists.filter(one => one === name).length;
    if (process.argv.includes('--by-entry') && during === 'removal') for (const [name, least] of [['editStateItem autobio:summaries', 2], ['redactStateItems autobio:summaries', 2], ...(UNREADABLE ? [['setStateJson autobio:chunks', 1]] : [['editStateItem autobio:chunks', 2], ['redactStateItems autobio:chunks', 1]]), ['setStateJson autobio:mergeQueue', 1]]) {
      if (count(name) < least) throw new Error(`premise: ${label} makes at least ${least} of ${name}, not ${count(name)}`);
    }
    if (UNREADABLE) {
      const byPlace = lists.filter(one => /^(edit|redact)\w* autobio:chunks$/.test(one));
      note(byPlace.length ? 'BAD a chunk record is written by place although one was left out' : 'ok, no chunk record is written by place', label);
    }
    const before = during === 'removal' ? await look(copyOf(from, 'before'), gone, { host: false }) : null;
    const whole = await look(path, gone, { host: false });
    const wholeStates = everything(path);
    if (whole.removed !== gone.length || (before && same(before.memories, whole.memories))) throw new Error(`premise: ${label} takes its rows out`);
    if (whole.faults.length) note('BAD a let-go that never stopped leaves faults', `${label}: ${whole.faults.slice(0, 3)}`);

    if (UNREADABLE) {
      const astray = copyOf(from, 'forgets');
      child(astray, { mode, rows: gone, at: -1, during, forgets: true });
      const after = await look(astray, gone, { host: false });
      const seen = after.faults[0] ?? (same(after.memories, whole.memories) ? null : 'other memories');
      note(`control, a load that forgets what it left out: ${seen ? 'caught' : during === 'removal' ? 'BAD, not caught' : 'no difference here'}`.replace(/^(.*)BAD, /, 'BAD $1'), `${label}: ${seen}`);
    }

    const usual = [];
    for (const [who, build] of builds) { usual.push(await repairsOf(copyOf(path, 'further'), build)); if (usual.at(-1)) note(`${label}: after one that never stopped, a start of ${who} writes ${usual.at(-1)}`, ''); }

    const listsOf = states => JSON.stringify([...states].filter(([id]) => LISTS.test(id)).sort());
    const ends = [listsOf(everything(copyOf(from, 'origin'))), listsOf(wholeStates)];

    const judge = async (copy, build, where, { config, say = note, around = work => work() } = {}) => {
      try {
        const after = await around(() => look(copy, gone, { host: false, build, config }));
        const none = before && same(after.memories, before.memories) && after.removed === 0;
        if (after.faults.length) say('BAD the memories disagree', `${where}: ${after.faults.slice(0, 3).join('; ')}`);
        if (after.rows !== (none ? before : whole).rows) say('BAD rows are missing', `${where}: ${after.rows} of ${whole.rows}`);
        if (none) say('ok, as before the let-go', where);
        else if (!same(after.memories, whole.memories) || after.removed !== gone.length) { say('BAD other memories than a let-go that never stopped', `${where}: ${after.removed} of ${gone.length} rows out, ${after.memories.summaries.length} of ${whole.memories.summaries.length} summaries, ${after.memories.chunks.length} of ${whole.memories.chunks.length} records`); return; }
        else {
          const states = everything(copy);
          const differ = [...new Set([...wholeStates.keys(), ...states.keys()])].filter(id => states.get(id) !== wholeStates.get(id));
          if (differ.some(id => LISTS.test(id))) say('BAD a list differs from the store that never stopped', `${where}: ${differ}`);
          else say(differ.length ? `ok, as if never stopped, but for ${differ.join(' ')}` : 'ok, every state as if never stopped', where);
        }
        // The next start has nothing left to repair, by either build, and folding goes on without a fault.
        for (const [i, [who, next]] of builds.entries()) {
          const repairs = await repairsOf(copyOf(copy, 'further'), next);
          if (repairs !== usual[i]) say('BAD a further start repairs again', `${where}, then ${who}: ${repairs || 'nothing'}`);
        }
        const done = await look(copy, gone, { host: false, build, settle: true });
        if (done.faults.length) say('BAD folding on from there leaves faults', `${where}: ${done.faults.slice(0, 3).join('; ')}`);
      } catch (error) { say('BAD the store does not open or fold', `${where}: ${error.message.slice(0, 300)}`); }
    };

    const caught = new Set();
    const watch = join(base, 'watched');
    rmSync(watch, { force: true });
    for (let n = cutsOnly ? made : 0; n <= made; n++) {
      const stopped = copyOf(from, `stopped-${n}`);
      const here = `${label}, killed ${n === made ? `after its ${made} writes` : `before write ${n} of ${made} (${order[n]})`}`;
      if (!child(stopped, { mode, rows: gone, at: n, during, toTheEnd: true, ...(n === made && !control && { watch }) }).killed) { note('BAD the kill never came', here); continue; }
      // Read without a start, which would repair it: the kill proves something only where the lists are neither old nor new.
      const half = !ends.includes(listsOf(everything(copyOf(stopped, 'as-left'))));
      note(half ? 'kills that left a let-go half written' : 'kills that left the lists old or new', here);
      if (control) {
        const hears = async (what, store, options) => {
          const heard = [];
          await judge(copyOf(store, 'broken'), own, here, { ...options, say: name => heard.push(name) });
          const bad = heard.find(name => name.startsWith('BAD'));
          note(`${label}, ${what}: ${bad ? `caught, "${bad}"` : 'not caught'}`);
          if (bad) caught.add(what);
        };
        const state = half ? 'kill left it half written' : 'kill left it old or new';
        await hears(`next start audit-only, ${state}`, stopped, { config: { topologyPolicy: 'report', auditOnly: true } });
        await hears(`removal recorded, next start doesn't finish it, ${state}`, stopped, { around: unfinished });
        const writes = await writesAtStart(copyOf(stopped, 'counted'), own);
        for (const [k, name] of writes.entries()) {
          await hears(`next start misses one write to ${name.split(':').at(-1)}`, stopped, { around: work => between(own, (_, one, write) => (one === k ? undefined : write()), work) });
        }
        const wrongOrder = copyOf(from, 'wrong-order');
        if (!child(wrongOrder, { mode, rows: gone, at: n, during, toTheEnd: true, early: true }).killed) note(`${label}, records freed first: it makes fewer writes then, so no kill`);
        else await hears('records freed before their summaries are dropped, next start whole', wrongOrder, {});
        continue;
      }
      if (cutsOnly) continue;
      for (const [who, build] of builds) {
        await judge(copyOf(stopped, 'next'), build, `${here}, then started by ${who}`);
        const repair = child(copyOf(stopped, 'counted'), { build, mode, rows: [], at: -1, during: 'repair' });
        for (let m = 0; m <= repair.made; m++) {
          const twice = copyOf(stopped, 'twice');
          const where = `${here}, then ${who} killed ${m === repair.made ? 'after its last write' : `before write ${m} of ${repair.made} (${repair.order[m]})`}`;
          if (!child(twice, { build, mode, rows: [], at: m, during: 'repair', toTheEnd: true }).killed) { note('BAD the kill never came', where); continue; }
          await judge(twice, build, where);
        }
      }
      // Starts that repair less leave more behind: what they leave must be what the build to go back to leaves.
      for (const config of [{ topologyPolicy: 'report' }, { auditOnly: true }, { topologyPolicy: 'report', auditOnly: true }]) {
        const [mine, theirs] = await Promise.all(builds.map(async ([, build], i) => {
          try { const { memories: held, removed, rows: has } = await look(copyOf(stopped, `set-${i}`), gone, { host: false, build, config }); return { held, removed, has }; } catch (error) { return { refused: error.message.replaceAll(/set-\d/g, '').slice(0, 200) }; }
        }));
        note(same(mine, theirs) ? `ok, with ${JSON.stringify(config)} both builds do the same` : 'BAD the two builds differ under these settings', `${here}, ${JSON.stringify(config)}: ${mine.refused ?? 'opens'} / ${theirs.refused ?? 'opens'}`);
      }
    }

    if (control) {
      for (const what of [/^removal recorded, .*half written$/, /^next start misses one write to summaries$/, /^next start misses one write to chunks$/]) {
        if (![...caught].some(one => what.test(one))) note('BAD a broken version was never caught, so this test proves too little', `${label}: ${what}`);
      }
      continue;
    }

    // A power loss can end the log inside any of these writes. Some save the store's other files, and sync the log first,
    // so the cuts begin where the last of those left it: from there on the other files are what they are at the end.
    const log = path => join(path, 'records.log');
    const end = join(base, `stopped-${made}`);
    const wrote = existsSync(watch) ? JSON.parse(readFileSync(watch, 'utf8')) : [];
    const last = wrote.findLastIndex(one => one.saved);
    const loose = wrote.slice(last + 1);
    const [low, high] = [wrote[last]?.size, statSync(log(end)).size];
    if (last === -1 || high !== wrote.at(-1).size || loose.filter(one => LISTS.test(one.name)).length !== lists.length) {
      note('BAD the cuts would not reach every write to the lists', `${label}: ${loose.length} writes after the last sync (${last}), ${lists.length} to the lists; the log ends at ${high}, after the last write at ${wrote.at(-1)?.size}`);
      continue;
    }
    const even = cutsOnly ? 200 : 40;
    const sizes = [...new Set([...Array.from({ length: even + 1 }, (_, i) => Math.floor(low + (high - low) * i / even)), ...loose.flatMap(one => [one.size - 1, one.size])])].filter(size => size >= low).sort((a, b) => a - b);
    let half = 0;
    for (const size of sizes) {
      const cut = copyOf(end, 'cut');
      truncateSync(log(cut), size);
      try { if (!ends.includes(listsOf(everything(copyOf(cut, 'as-left'))))) half++; } catch { /* the starts below say so */ }
      for (const [who, build] of builds) await judge(copyOf(cut, 'cut-next'), build, `${label}, the log cut at ${size - low} of the ${high - low} bytes since the last sync, then started by ${who}`, { say: (name, detail) => note(`power cut: ${name}`.replace(/^(power cut: )BAD /, 'BAD $1'), detail) });
    }
    note(`${label}: the log cut at ${sizes.length} places in the ${high - low} bytes of ${loose.length} writes since the last sync: ${inOrder(loose.map(one => one.name))}`, '');
    note(half ? `${label}: ${half} of the cuts left the let-go half written` : 'BAD no cut left a let-go half written, so nothing was tested', label);
    // A cut into what was synced can't happen, and the checks must not pass it.
    const heard = [];
    const deep = copyOf(end, 'cut');
    truncateSync(log(deep), low - 50);
    await judge(deep, own, label, { say: name => heard.push(name) });
    note(heard.some(name => name.startsWith('BAD')) ? 'control, a cut into synced bytes: caught' : 'BAD the control, a cut into synced bytes, was not caught', label);
  }

  if (!cutsOnly && !control) { await besideAnother(builds, folded, ids[4]); await throwing(builds, folded, rows, more); }
}

/** Two writers: the first one's merges after the second moved the list, killed before each write, by both builds. */
async function besideAnother(builds, folded, row) {
  const mode = 'presented, retractRows';
  const other = ['two writers', 'two writers, go back'];
  const run = (at, i) => { const path = copyOf(folded, other[i]); return { path, ...child(path, { build: builds[i][1], mode, rows: [row], at, during: 'two writers' }) }; };
  const ends = [run(-1, 0), run(-1, 1)];
  const end = ends.map(({ path }) => stored(path));
  note(`two writers: ${ends[0].made} store writes: ${inOrder(ends[0].order)}`, '');
  if (!ends[0].order.includes('editStateItem autobio:summaries')) throw new Error('premise: the first writer merges');
  if (!same(ends[0].order, ends[1].order)) note('BAD the two builds write in another order', `two writers: ${inOrder(ends[1].order)}`);
  if (!same(end[0], end[1])) note('BAD the two builds end with other summaries', 'two writers');
  const known = new Map([...stored(folded), ...end[0]].map(one => [one.id, one.holds]));
  for (let n = 0; n < Math.min(ends[0].made, ends[1].made); n++) {
    const [mine, theirs] = [run(n, 0), run(n, 1)];
    if (!mine.killed || !theirs.killed) note('BAD the kill never came', `two writers ${n}`);
    const where = `two writers, killed before write ${n} of ${ends[0].made} (${ends[0].order[n]})`;
    const now = stored(mine.path);
    const wrong = now.find(one => known.get(one.id) !== one.holds);
    if (wrong || new Set(now.map(one => one.id)).size !== now.length) note('BAD a stored summary was overwritten', `${where}: ${wrong?.id ?? 'one is there twice'}`);
    else if (!same(now, stored(theirs.path))) note('BAD the two builds leave other summaries', where);
    else note('ok, two writers leave the same in both builds and no summary is overwritten', where);
    const [after, alike] = [await look(mine.path, [row], { host: false }), await look(theirs.path, [row], { host: false, build: builds[1][1] })];
    if (!same(after, alike)) note('BAD the next start differs between the builds', `${where}: ${after.faults.slice(0, 3)} / ${alike.faults.slice(0, 3)}`);
    else note(after.faults.length ? 'both builds leave the same faults after two writers' : 'ok, no faults after two writers', `${where}: ${after.faults.slice(0, 3)}`);
  }
}

if (process.argv.includes('--merges')) await merges();
else if (process.argv.includes('--steps')) { try { await steps(); } catch (error) { note('BAD the steps themselves stopped', error.stack.slice(0, 700)); } }
else for (const [mode, { presented, lets = false, single = false, count = 60 }] of Object.entries(MODES)) {
  if (only && only !== (count > 60 ? 'large' : 'small')) continue;
  const folded = join(base, mode.replaceAll(/\W+/g, '-'));
  const cm = await open(folded);
  fill(cm);
  if (presented) cm.presentRows([]);
  const ids = [];
  for (let i = 0; i < count; i++) {
    ids.push(cm.addMessage(i % 2 ? 'Claude' : 'User', [text(`TAG${i} ${'word '.repeat(60)}`)]));
    if (presented) cm.presentRows([ids[i]]);
  }
  await drain(cm);
  note(`${mode}: ${count} rows folded, memories ${mark(memories(cm))}`, '');
  const under = list(cm, 'summaries').find(one => one.level === 1 && one.sourceIds.includes(ids[4]));
  const deep = under && (under.parentId ?? under.mergedInto);
  cm.close();
  addUnreadable(folded);
  goesByIndex(folded, mode);
  if (!deep) throw new Error(`premise: row 4 is under a merged summary (${mode})`);

  if (mode === 'presented, retractRows') try {
    // A strategy that folds nothing takes the row out and presents it again at the end, so the next open that folds
    // finds a summary whose rows no longer stand together, and lets go of it. That open is killed before each write.
    const split = join(base, 'split');
    cpSync(folded, split, { recursive: true });
    const plain = await ContextManager.open({ path: split, namespace: 'agent', strategy: new PassthroughStrategy() });
    plain.retractRows([ids[4]], { undone: true });
    plain.presentRows([ids[4]]);
    const stale = memories(plain);
    plain.close();
    const fresh = () => { const copy = join(base, 'opening'); rmSync(copy, { recursive: true, force: true }); cpSync(split, copy, { recursive: true }); return copy; };
    const path = fresh();
    const { made } = child(path, { mode, rows: [], at: -1, during: 'repair' });
    const whole = await look(path, []);
    if (same(whole.memories, stale)) throw new Error('premise: the open lets go of the split summary');
    if (whole.faults.length) note('BAD an uninterrupted open leaves faults', String(whole.faults.slice(0, 3)));
    note(`an open that lets go of a split summary: ${made} store writes`, '');
    for (let at = 0; at < made; at++) for (const again of [null, 0, 1, 3]) {
      const copy = fresh();
      if (!child(copy, { mode, rows: [], at, during: 'repair' }).killed) { note('BAD the kill never came', `split ${at}`); continue; }
      if (again !== null && !child(copy, { mode, rows: [], at: again, during: 'repair' }).killed && again > 0) continue;
      const where = `an open that lets go, killed before write ${at} of ${made}${again === null ? '' : ` and again before write ${again} of the next`}`;
      let after;
      try { after = await look(copy, []); } catch (error) { note('BAD the store does not open', `${where}: ${error.message.slice(0, 300)}`); continue; }
      if (after.faults.length) note('BAD the memories disagree', `${where}: ${after.faults.slice(0, 3).join('; ')}`);
      else if (after.rows !== whole.rows) note('BAD rows are missing', `${where}: ${after.rows} of ${whole.rows}`);
      else note(same(after.memories, whole.memories) ? 'ok, an open that lets go ends as if never stopped' : 'BAD an open that lets go leaves other memories', where);
      const done = await look(copy, [], { settle: true });
      if (done.faults.length) note('BAD folding on from there leaves faults', `${where}: ${done.faults.slice(0, 3).join('; ')}`);
    }
  } catch (error) { note('BAD the split case itself failed', error.stack.slice(0, 500)); }

  const cases = count > 60 ? [['600 rows in a run', ids.slice(100, 700)], ['600 rows, two of each three', ids.filter((_, i) => i % 3)]]
    : [['one row', [ids[4]]], ['four rows, two chunks apart', [ids[4], ids[5], ids[12], ids[30]]], ['a run of rows', ids.slice(3, 15)]];
  for (const [how, rows] of cases) {
    const label = `${mode}, ${how}`;
    const fresh = name => { const copy = join(base, name); rmSync(copy, { recursive: true, force: true }); cpSync(folded, copy, { recursive: true }); return copy; };
    const path = fresh('whole');
    const { made, order } = child(path, { mode, rows, at: -1, during: 'removal' });
    const before = await look(fresh('before'), rows, { lets });
    const whole = await look(path, rows, { lets });
    if (whole.removed !== rows.length) throw new Error(`premise: ${label} removes its rows`);
    if (whole.faults.length) note('BAD an uninterrupted removal leaves faults', `${label}: ${whole.faults.slice(0, 3)}`);
    note(`${label}: ${made} store writes: ${inOrder(order)}`, '');
    const wholeStates = everything(path);
    for (let at = part - 1; at < made; at += parts) for (const again of [null, 0, 1, 3]) {
      const copy = fresh('stopped');
      if (!child(copy, { mode, rows, at, during: 'removal' }).killed) { note('BAD the kill never came', `${label} ${at}`); continue; }
      if (again === null && at % 2) { const log = join(copy, 'records.log'); const extra = readFileSync(log).subarray(0, 40); writeFileSync(log, extra, { flag: 'a' }); }
      if (again !== null && !child(copy, { mode, rows, at: again, during: 'repair' }).killed && again > 0) continue;
      const where = `${label}, killed before write ${at} of ${made}${again === null ? '' : ` and again before write ${again} of the next open`}`;
      let after;
      try { after = await look(copy, rows, { lets }); } catch (error) { note('BAD the store does not open', `${where}: ${error.message.slice(0, 300)}`); continue; }
      if (after.faults.length) note('BAD the memories disagree', `${where}: ${after.faults.slice(0, 3).join('; ')}`);
      else if (same(after.memories, whole.memories) && after.removed === rows.length) {
        note('ok, as if never stopped', '');
        const states = everything(copy);
        const differ = [...new Set([...wholeStates.keys(), ...states.keys()])].filter(id => states.get(id) !== wholeStates.get(id));
        const lists = differ.filter(id => /autobio:(summaries|chunks|mergeQueue)/.test(id));
        if (lists.length) note('BAD a list differs from the store that never stopped', `${where}: ${lists}`);
        else note(differ.length ? `other states differ from the store that never stopped: ${differ.join(' ')}` : 'ok, every state is the same as in the store that never stopped', where);
      }
      else if (same(after.memories, before.memories) && after.removed === 0) note('ok, as before the removal', '');
      else if (single && after.removed > 0 && after.removed < rows.length) note('ok, some of the separate removals were made', '');
      else note('BAD other memories than either', `${where}: ${after.removed} of ${rows.length} rows removed, ${after.memories.summaries.length} summaries (whole ${whole.memories.summaries.length}, before ${before.memories.summaries.length}), ${after.memories.chunks.length} chunks (whole ${whole.memories.chunks.length}, before ${before.memories.chunks.length})`);
      const settled = await look(copy, rows, { lets });
      if (!same(settled.memories, after.memories)) note('BAD a second open changes the memories again', where);
      const done = await look(copy, rows, { settle: true, lets });
      if (done.faults.length) note('BAD folding on from there leaves faults', `${where}: ${done.faults.slice(0, 3).join('; ')}`);
    }
  }
}
for (const [name, n] of Object.entries(tally)) console.log(`${String(n).padStart(6)}  ${name}`);
for (const one of problems) console.log(one);
process.exit(problems.length ? 1 : 0);
