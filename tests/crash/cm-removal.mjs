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
const { AutobiographicalStrategy, ContextManager, PassthroughStrategy } = await import(pathToFileURL(join(root, 'dist/src/index.js')));
const { JsStore } = createRequire(join(root, 'package.json'))('@animalabs/chronicle');
const FOLDING = { compressionModel: 'mock', targetChunkTokens: 200, recentWindowTokens: 300, headWindowTokens: 0, mergeThreshold: 3 };
const text = value => ({ type: 'text', text: value });
let calls = 0;
const membrane = { complete: async () => ({ stopReason: 'end_turn', content: [text(`[summary ${++calls}] ${'mem '.repeat(400)}`)], usage: { input_tokens: 10, output_tokens: 10 } }) };
const open = path => ContextManager.open({ path, namespace: 'agent', strategy: new AutobiographicalStrategy(FOLDING), membrane });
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

/** From here on, every call that changes the store counts, and the one numbered `at` never happens: the process dies first. */
function dieBefore(at, countFile) {
  let made = 0;
  const order = [];
  for (const name of Object.getOwnPropertyNames(JsStore.prototype).filter(one => /^(set|append|edit|redact|tree(Set|Remove|Batch)|register|updateState|create(Branch|Empty)|switch|delete|compact|storeBlob)/.test(one) && one !== 'setAutoSnapshot')) {
    const real = JsStore.prototype[name];
    JsStore.prototype[name] = function (...args) {
      if (made++ === at) process.kill(process.pid, 'SIGKILL');
      order.push(`${name} ${typeof args[0] === 'string' ? args[0].replace(/^agent\//, '') : ''}`.trim());
      return real.apply(this, args);
    };
  }
  process.on('exit', () => writeFileSync(countFile, JSON.stringify({ made, order })));
}

const HOST = process.argv.includes('--host');
console.error = console.warn = () => {};
if (process.argv[3] === '--child') {
  const { path, mode, rows, at, during, count } = JSON.parse(process.argv[4]);
  if (during === 'repair') dieBefore(at, count);
  const cm = await open(path);
  if (during === 'removal') { dieBefore(at, count); MODES[mode].out(cm, rows); }
  if (during === 'folding') { dieBefore(at, count); await drain(cm); }
  cm.close();
  process.exit(0);
}

const base = mkdtempSync(join(tmpdir(), 'cm-crash-'));
process.on('exit', () => rmSync(base, { recursive: true, force: true }));
const problems = [];
const tally = {};
const note = (name, detail) => { tally[name] = (tally[name] ?? 0) + 1; if (name.startsWith('BAD') && problems.length < 40) problems.push(`${name}: ${detail}`); };

function child(path, options) {
  const count = join(base, 'count');
  rmSync(count, { force: true });
  const { signal, status, stderr } = spawnSync(process.execPath, [fileURLToPath(import.meta.url), root, '--child', JSON.stringify({ path, count, ...options })], { encoding: 'utf8', timeout: 60_000 });
  if (signal !== 'SIGKILL' && status !== 0) throw new Error(`the child failed (${signal ?? status}): ${stderr.slice(-400)}`);
  return { killed: signal === 'SIGKILL', ...(existsSync(count) ? JSON.parse(readFileSync(count, 'utf8')) : { made: null, order: [] }) };
}

const memories = cm => ({
  summaries: list(cm, 'summaries').map(one => [one.id, one.level, one.sourceIds, one.parentId ?? one.mergedInto ?? null]),
  chunks: list(cm, 'chunks').map(one => [one.id, one.sourceIds, one.compressed, one.summaryId ?? null]),
});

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

async function look(path, gone, { settle = false, lets = true } = {}) {
  const cm = await open(path);
  try {
    // removeMessage's doc leaves a removal that was cut short to this call, which a host makes.
    if (HOST && cm.windowMode() === 'presented') cm.retractAbsentRows();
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
  try { return new Map(store.listStates().map(({ id }) => [id, mark(store.getStateJson(id) ?? null)])); } finally { store.close(); }
}
/** The writes in the order they were made, with repeats counted. */
const inOrder = order => order.reduce((all, one) => { const last = all.at(-1); if (last?.[0] === one) last[1]++; else all.push([one, 1]); return all; }, []).map(([one, n]) => (n > 1 ? `${one} x${n}` : one)).join(', ');

/** How many summaries a merged one is made of without naming it as their parent. */
const unmarked = ({ summaries }) => { const parent = new Map(summaries.map(([id, , , up]) => [id, up])); return summaries.filter(([, level]) => level > 1).flatMap(([id, , from]) => from.filter(one => parent.get(one) !== id)).length; };

// Folding writes a merged summary first and then marks each of its sources, so it is killed before each of its writes too.
async function merges() {
  const start = join(base, 'unfolded');
  const cm = await open(start);
  cm.presentRows([]);
  for (let i = 0; i < 60; i++) cm.presentRows([cm.addMessage(i % 2 ? 'Claude' : 'User', [text(`TAG${i} ${'word '.repeat(60)}`)])]);
  cm.close();
  const fresh = () => { const copy = join(base, 'folding'); rmSync(copy, { recursive: true, force: true }); cpSync(start, copy, { recursive: true }); return copy; };
  const path = fresh();
  const { made } = child(path, { mode: 'presented, retractRows', rows: [], at: -1, during: 'folding' });
  const end = new Map(stored(path).map(one => [one.id, one]));
  const left = createHash('sha256');
  const whole = await look(path, []);
  const merged = whole.memories.summaries.filter(([, level]) => level > 1).length;
  if (!merged) throw new Error('premise: the folding merges');
  if (whole.faults.length) note('BAD folding that nothing stops leaves faults', String(whole.faults.slice(0, 3)));
  note(`folding 60 rows: ${made} store writes, ${merged} merged summaries, ${unmarked(whole.memories)} sources without their mark, memories ${mark(whole.memories)}`, '');
  const step = Math.max(1, made / 250);
  for (let n = 0; n < made; n += step) for (const again of [null, 0, 2]) {
    const at = Math.floor(n);
    const copy = fresh();
    if (!child(copy, { mode: 'presented, retractRows', rows: [], at, during: 'folding' }).killed) { note('BAD the kill never came', `folding ${at}`); continue; }
    if (again === null) {
      // Each entry must already be what it is at the end, but for a mark still to come: a mark at a wrong place would replace a neighbour.
      const now = stored(copy);
      left.update(JSON.stringify([at, now]));
      const wrong = now.find(one => { const last = end.get(one.id); return !last || last.holds !== one.holds || (one.parent && one.parent !== last.parent); });
      if (wrong || new Set(now.map(one => one.id)).size !== now.length) note('BAD a stored summary was overwritten', `folding, killed before write ${at}: ${wrong?.id ?? 'one is there twice'}`);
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

const same = (one, other) => JSON.stringify(one) === JSON.stringify(other);
if (process.argv.includes('--merges')) await merges();
else for (const [mode, { presented, lets = false, single = false, count = 60 }] of Object.entries(MODES)) {
  const folded = join(base, mode.replaceAll(/\W+/g, '-'));
  const cm = await open(folded);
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
    for (let at = 0; at < made; at++) for (const again of [null, 0, 1, 3]) {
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
