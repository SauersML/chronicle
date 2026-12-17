// A model of a chronicle store: seeded operations, what each must do, and what a store shows.
// The writer applies an operation to a store, the checker applies it to the model, and after a
// crash the reopened store must show the model as it stood after the last operation that returned,
// or after the one in flight.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

export const load = path => createRequire(import.meta.url)(path).JsStore;
export const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 16);

const sorted = value => Array.isArray(value) ? value.map(sorted)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])]))
  : value;
export const canonical = value => JSON.stringify(sorted(value));

export function rng(seed, i) {
  const bytes = createHash('sha256').update(`${seed}/${i}`).digest();
  let a = bytes.readUInt32LE(0);
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: n => Math.floor(next() * n), pick: list => list[Math.floor(next() * list.length)] };
}

const SLOTS = {
  log: { strategy: 'append_log', deltaSnapshotEvery: 7, fullSnapshotEvery: 3 },
  ids: { strategy: 'append_log', deltaSnapshotEvery: 5, fullSnapshotEvery: 2 },
  cfg: { strategy: 'snapshot' },
  files: { strategy: 'tree' },
};
const FIRST_SLOTS = Object.keys(SLOTS).length;
const INDEXED = { slot: 'log', field: '/k' };

/** A large store starts with `filler` records and a list of `heavy` items, which the writer makes before its first operation. */
export const empty = ({ heavy, filler, base = filler + 1, burst, spread }) => {
  const start = heavy ? { head: base, states: { heavy } } : { head: 0, states: {} };
  return { current: 'main', strategies: heavy ? { heavy: 'append_log', ...(burst && { busy: 'append_log' }), ...(spread && { spread: 'append_log' }) } : {}, blobs: [], branches: { main: { ...start, records: [], history: [start] } } };
};

const text = (r, i) => {
  const size = r.int(40) === 0 ? 100_000 + r.int(200_000) : r.int(10) === 0 ? 4000 + r.int(9000) : r.int(300);
  return `${i}:`.padEnd(size + 4, String.fromCharCode(97 + (i % 26)));
};
const item = (r, i, part = 0) => ({ n: i, part, k: `k${r.int(5)}`, t: text(r, i) });
const entry = (r, m) => ({ blobHash: m.blobs.length ? r.pick(m.blobs).hash : '0'.repeat(64), size: r.int(1000), mode: 420 });
const list = (branch, slot) => branch.states[slot] ?? [];
const edited = (branch, slot, value) => ({ ...branch, states: { ...branch.states, [slot]: value } });
const path = r => `d${r.int(3)}/f${r.int(8)}`;
const child = (m, name, states, head) => ({
  ...m, branches: { ...m.branches, [name]: { head, states, records: [], history: [{ head, states }] } },
});

// weight, args(random, i, model, branch) or null when it can't run now, run(store handle on the
// branch, args), and branch(branch, args, result) or store(model, args, result) for the model.
// `checkpoint` marks calls that promise their change is on the disk when they return.
const OPS = {
  record: { weight: 10, args: (r, i) => ({ n: i, t: text(r, i) }), run: (s, a) => s.appendJson('journal', a),
    branch: (b, a, { id, seq }) => ({ ...b, records: [...b.records, { n: a.n, id, seq, sum: hash(canonical(a)) }] }) },
  append: { weight: 14, args: (r, i) => item(r, i), run: (s, a) => s.appendToStateJson('log', a),
    branch: (b, a) => edited(b, 'log', [...list(b, 'log'), a]) },
  many: { weight: 5, needs: 'appendManyToStateJson', args: (r, i) => Array.from({ length: 1 + r.int(5) }, (_, part) => item(r, i, part)),
    run: (s, a) => s.appendManyToStateJson('log', a), branch: (b, a) => edited(b, 'log', [...list(b, 'log'), ...a]) },
  // #106 reads items from the log only where a record holds 16 or more, so these runs ask for long batches.
  bulk: { weight: 6, asked: true, needs: 'appendManyToStateJson', args: (r, i) => Array.from({ length: 16 + r.int(30) }, (_, part) => ({ n: i, part, k: `k${r.int(5)}`, t: `${i}/${part}`.padEnd(10 + r.int(200), 'z') })),
    run: (s, a) => s.appendManyToStateJson('log', a), branch: (b, a) => edited(b, 'log', [...list(b, 'log'), ...a]) },
  ident: { weight: 6, needs: 'appendToStateJsonWithIdentity', args: (r, i) => item(r, i), run: (s, a) => s.appendToStateJsonWithIdentity('ids', a, 'id', 'seq'),
    branch: (b, a, { id, seq }) => edited(b, 'ids', [...list(b, 'ids'), { ...a, id, seq }]) },
  manyIdent: { weight: 4, needs: 'appendManyToStateJsonWithIdentity', args: (r, i) => Array.from({ length: 1 + r.int(4) }, (_, part) => item(r, i, part)),
    run: (s, a) => s.appendManyToStateJsonWithIdentity('ids', a, 'id', 'seq'),
    branch: (b, a, { id, seq }) => edited(b, 'ids', [...list(b, 'ids'), ...a.map(one => ({ ...one, id, seq }))]) },
  edit: { weight: 6, args: (r, i, m, b) => list(b, 'log').length ? { at: r.int(list(b, 'log').length), to: item(r, i) } : null,
    run: (s, a) => s.editStateItem('log', a.at, Buffer.from(JSON.stringify(a.to))),
    branch: (b, a) => edited(b, 'log', list(b, 'log').with(a.at, a.to)) },
  redact: { weight: 2, args: (r, i, m, b) => { const start = r.int(list(b, 'log').length); return list(b, 'log').length > 5 ? { start, end: start + 1 + r.int(4) } : null; },
    run: (s, a) => s.redactStateItems('log', a.start, a.end), branch: (b, a) => edited(b, 'log', list(b, 'log').toSpliced(a.start, a.end - a.start)) },
  set: { weight: 7, args: (r, i) => ({ n: i, t: text(r, i) }), run: (s, a) => s.setStateJson('cfg', a), branch: (b, a) => edited(b, 'cfg', a) },
  treeSet: { weight: 5, args: (r, i, m) => ({ path: path(r), entry: entry(r, m) }), run: (s, a) => s.treeSet('files', a.path, a.entry),
    branch: (b, a) => edited(b, 'files', { ...b.states.files, [a.path]: a.entry }) },
  treeRemove: { weight: 2, args: r => ({ path: path(r) }), run: (s, a) => s.treeRemove('files', a.path),
    branch: (b, a) => { const { [a.path]: _, ...rest } = b.states.files ?? {}; return edited(b, 'files', rest); } },
  treeBatch: { weight: 2, args: (r, i, m) => ['x', 'y'].map(name => ({ op: 'set', path: `${path(r)}${name}`, entry: entry(r, m) })),
    run: (s, a) => s.treeBatch('files', a), branch: (b, a) => edited(b, 'files', { ...b.states.files, ...Object.fromEntries(a.map(one => [one.path, one.entry])) }) },
  blob: { weight: 3, args: (r, i) => ({ t: text(r, i) }), run: (s, a) => ({ hash: s.storeBlob(Buffer.from(a.t), 'text/plain') }),
    store: (m, a, { hash: name }) => ({ ...m, blobs: [...m.blobs, { hash: name, sum: hash(a.t) }] }) },
  compact: { weight: 1, args: r => ({ slot: r.pick(['log', 'ids', 'files']) }), run: (s, a) => s.compactState(a.slot), branch: b => b },
  index: { weight: 1, needs: 'registerStateFieldIndex', args: () => ({}), run: s => s.registerStateFieldIndex(INDEXED.slot, INDEXED.field, 'string'), branch: b => b },
  sync: { weight: 4, checkpoint: true, args: () => ({}), run: s => s.sync(), store: m => m },
  register: { weight: 1, checkpoint: true, args: (r, i) => ({ id: `late-${i}`, ...r.pick(Object.values(SLOTS)) }), run: (s, a) => s.registerState(a),
    store: (m, a) => ({ ...m, strategies: { ...m.strategies, [a.id]: a.strategy } }) },
  retune: { weight: 1, needs: 'updateStateStrategy', checkpoint: true, args: r => ({ id: 'log', strategy: 'append_log', deltaSnapshotEvery: 3 + r.int(9), fullSnapshotEvery: 2 + r.int(3) }),
    run: (s, a) => s.updateStateStrategy(a), store: m => m },
  fork: { weight: 2, checkpoint: true, args: (r, i, m) => ({ name: `b${i}`, from: r.pick(Object.keys(m.branches)) }), run: (s, a) => s.createBranch(a.name, a.from),
    store: (m, a) => child(m, a.name, m.branches[a.from].states, m.branches[a.from].head) },
  forkSome: { weight: 1, needs: 'createBranchWithStates', checkpoint: true, args: (r, i, m) => ({ name: `s${i}`, from: r.pick(Object.keys(m.branches)) }),
    run: (s, a) => s.createBranchWithStates(a.name, a.from, { stateIds: ['log'] }),
    store: (m, a) => { const { states, head } = m.branches[a.from]; return child(m, a.name, states.log ? { log: states.log } : {}, head); } },
  forkAt: { weight: 2, checkpoint: true, args: (r, i, m) => { const from = r.pick(Object.keys(m.branches)); const at = r.pick(m.branches[from].history); return { name: `p${i}`, from, at: at.head, states: at.states }; },
    run: (s, a) => s.createBranchAt(a.name, a.from, a.at), store: (m, a) => child(m, a.name, a.states, a.at) },
  forkEmpty: { weight: 1, checkpoint: true, args: (r, i, m) => ({ name: `e${i}`, from: r.pick(Object.keys(m.branches)) }), run: (s, a) => s.createEmptyBranch(a.name, a.from),
    store: (m, a) => child(m, a.name, {}, m.branches[a.from].head) },
  switch: { weight: 3, checkpoint: true, args: (r, i, m) => ({ name: r.pick(Object.keys(m.branches)) }), run: (s, a) => s.switchBranch(a.name),
    store: (m, a) => ({ ...m, current: a.name }) },
  drop: { weight: 2, checkpoint: true, args: (r, i, m) => { const names = Object.keys(m.branches).filter(name => name !== 'main' && name !== m.current); return names.length ? { name: r.pick(names) } : null; },
    run: (s, a) => s.deleteBranch(a.name), store: (m, a) => { const { [a.name]: _, ...branches } = m.branches; return { ...m, branches }; } },
};

// A run with `burst` first makes that many appends to one list, with a sync at every tenth, as a busy host does.
OPS.busy = { weight: 0, args: (size, i) => ({ n: i, k: `k${i % 5}`, t: `${i}:`.padEnd(size, 'b') }),
  run: (s, a) => { const record = s.appendToStateJson('busy', a); if (a.n % 10 === 0) s.sync(); return record; }, branch: b => edited(b, 'busy', (b.states.busy ?? 0) + 1) };
export const BURST_FROM = FIRST_SLOTS;

// A store with a `crowd` has many small states on many branches, so that state.bin is large. In its burst every fifth call
// sets one of those states on main. With `crowd.all` every call does, and each tenth also syncs, so no list grows.
// With `crowd.batches` too, every 200th call adds a long batch to a list instead: few enough that the log stays shorter
// than the state files and the save stays put off, so only the log holds those items.
export const crowdId = k => `crowd/${k}`.padEnd(48, '-');
const batched = (i, crowd) => Boolean(crowd.batches) && i % 200 === 55;
const tinted = (i, crowd) => !batched(i, crowd) && (crowd.all || i % 5 === 3);
const tintOf = (i, states) => i * 37 % states;
OPS.tint = { weight: 0, args: ({ states, all }, i) => ({ k: tintOf(i, states), n: i, ...(all && i % 10 === 0 && { sync: true }) }),
  run: (s, { sync, ...a }) => { const record = s.setStateJson(crowdId(a.k), a); if (sync) s.sync(); return record; }, branch: (b, a) => edited(b, 'tint', a.n) };
/** The states that crowd branch `b` has set itself. */
export const crowdOwn = (b, states) => [0, 1, 2].map(j => (b * 13 + j * 301) % states);
const busyCalls = config => Array.from({ length: config.burst }, (_, j) => BURST_FROM + j).filter(i => !config.crowd || !(tinted(i, config.crowd) || batched(i, config.crowd)));

/** What is wrong with the crowd's states: all of main's, and a sample of each other branch's. `skipped` are the calls that a kill cut off before they changed anything. */
export function crowdFaults(store, { crowd, seed }, model, skipped) {
  if (!crowd) return null;
  const current = store.currentBranch().name;
  const on = name => { if ('view' in store) return store.view(name); store.switchBranch(name); return store; };
  const last = new Map();
  for (let i = BURST_FROM; i <= (model.branches.main.states.tint ?? -1); i++) if (tinted(i, crowd) && !skipped.has(i)) last.set(tintOf(i, crowd.states), i);
  const wrong = (name, k, want) => { const got = on(name).getStateJson(crowdId(k)); return canonical(got ?? null) === canonical(want) ? null : `state ${k} of branch ${name}: expected ${canonical(want)}, found ${canonical(got ?? null)}`; };
  try {
    for (let k = 0; k < crowd.states; k++) { const fault = wrong('main', k, { k, n: last.get(k) ?? -1 }); if (fault) return fault; }
    const names = store.listBranches().map(one => one.name).filter(name => name.startsWith('crowd-'));
    if (names.length !== crowd.branches) return `${names.length} of ${crowd.branches} crowd branches are listed`;
    for (let b = 0; b < crowd.branches; b++) {
      const r = rng(`crowd/${seed}/${b}`, 0);
      const own = crowdOwn(b, crowd.states);
      for (const k of [...own, ...Array.from({ length: 12 }, () => r.int(crowd.states))]) { const fault = wrong(`crowd-${b}`, k, own.includes(k) ? { k, b } : { k, n: -1 }); if (fault) return fault; }
    }
    return null;
  } finally { if (!('view' in store)) store.switchBranch(current); }
}

export const kinds = (JsStore, asked = []) => Object.keys(OPS).filter(kind => (!OPS[kind].asked || asked.includes(kind)) && (!OPS[kind].needs || OPS[kind].needs in JsStore.prototype));
export const views = JsStore => 'view' in JsStore.prototype;

const FIRST = Object.entries(SLOTS);

/** The operation `i` of a run: a function of the seed, the number and the model alone. */
export function choose(config, i, m) {
  // A registration that a kill cut off is made again, as a host does at its next start.
  const missing = FIRST.find(([id]) => !(id in m.strategies));
  if (missing) return { kind: 'register', checkpoint: true, on: m.current, args: { id: missing[0], ...missing[1] } };
  if (config.burst && config.crowd && i < BURST_FROM + config.burst && batched(i, config.crowd)) return { kind: 'bulk', checkpoint: false, on: m.current, args: OPS.bulk.args(rng(config.seed, i), i) };
  if (config.burst && i < BURST_FROM + config.burst) return config.crowd && tinted(i, config.crowd) ? { kind: 'tint', checkpoint: false, on: m.current, args: OPS.tint.args(config.crowd, i) } : { kind: 'busy', checkpoint: false, on: m.current, args: OPS.busy.args(config.size, i) };
  const r = rng(config.seed, i);
  const other = config.views && r.int(4) === 0 ? r.pick(Object.keys(m.branches)) : m.current;
  const deck = config.kinds.flatMap(kind => Array(OPS[kind].weight).fill(kind));
  for (;;) {
    const kind = r.pick(deck);
    const on = OPS[kind].branch ? other : m.current;
    const args = OPS[kind].args(r, i, m, m.branches[on]);
    if (args) return { kind, checkpoint: OPS[kind].checkpoint === true, on, args };
  }
}

/** Run it on a store and give back what the model needs from the result. */
export function run(store, m, op) {
  const at = op.on === m.current ? store : store.view(op.on);
  const result = OPS[op.kind].run(at, op.args);
  const record = result?.record ?? result;
  const head = OPS[op.kind].branch ? at.currentSequence() : undefined;
  return { id: record?.id, seq: record?.sequence, hash: result?.hash, head };
}

export function apply(m, op, result) {
  const { store, branch } = OPS[op.kind];
  if (store) return store(m, op.args, result);
  const before = m.branches[op.on];
  const after = branch(before, op.args, result);
  const head = result.head ?? before.head;
  const history = [...before.history, { head, states: after.states }].slice(-60);
  return { ...m, branches: { ...m.branches, [op.on]: { ...after, head, history } } };
}

/** What a store that matches the model shows, as one string per part. */
export function expected(m, masked) {
  const mask = value => value?.n === masked && 'id' in value ? { ...value, id: '?', seq: '?' } : value;
  const branches = Object.fromEntries(Object.entries(m.branches).map(([name, b]) => {
    const slots = Object.fromEntries(Object.keys(SLOTS).map(slot => [slot,
      slot === 'files' ? b.states.files ?? {} : Array.isArray(b.states[slot]) ? b.states[slot].map(mask) : b.states[slot] ?? null]));
    return [name, { slots, parts: 'as the whole lists', lens: [b.states.log?.length ?? null, b.states.ids?.length ?? null, b.states.heavy ?? null, b.states.busy ?? null], records: b.records.map(mask),
      index: Object.fromEntries([0, 1, 2, 3, 4].map(k => [`k${k}`, (b.states.log ?? []).flatMap((one, at) => one.k === `k${k}` ? [at] : [])])) }];
  }));
  return { current: m.current, strategies: m.strategies, branches };
}

/** What is wrong with the filler records, reading a sample of them by ID, by type and by sequence. */
export function fillerFaults(store, { heavy, filler, spread }) {
  if (!heavy) return null;
  if (spread) {
    // Its items lie far apart in the log, so a build that reads list items from there must go to each place.
    const items = ('view' in store ? store.view('main') : store).getStateJson('spread') ?? [];
    if (items.length !== spread) return `the spread list holds ${items.length} of ${spread} items`;
    const wrong = items.findIndex((one, n) => canonical(one) !== canonical(apart(n)));
    if (wrong !== -1) return `item ${wrong} of the spread list reads as another`;
  }
  const ids = store.getRecordIdsByType('filler');
  if (ids.length !== filler) return `${ids.length} of ${filler} filler records are listed`;
  const some = [0, filler - 1, ...Array.from({ length: 60 }, (_, i) => (i * 7919) % filler)];
  const read = store.getRecords ? store.getRecords(some.map(at => ids[at])) : some.map(at => store.getRecord(ids[at]));
  const wrong = some.find((at, i) => JSON.parse(read[i]?.payload.toString() ?? 'null')?.f !== at);
  return wrong === undefined ? null : `filler record ${wrong} reads as another or as nothing`;
}

export const apart = n => ({ s: n, t: `${n}/`.padEnd(200, 's') });
const heavyItem = (n, { heavy, large }) => ({ n: -1, at: n * 7919 % heavy, ...(large && { s: wide(n) }) });
export const wide = n => `${n}/`.padEnd(180, String(n));
export const rebuilt = new Set();

/** Parts of a list, read before anything reads it whole, each with what the whole list must hold there. */
export function partsOf(at, slot) {
  if (!('getStateSlice' in at)) return [];
  const len = at.getStateLen(slot);
  if (!len) return [];
  const r = rng(`parts/${slot}/${len}`, 0);
  const json = bytes => JSON.parse(bytes?.toString() ?? 'null');
  const [from, one, count] = [r.int(len), r.int(len), 1 + r.int(9)];
  const parts = [[`tail of 5 of ${len}`, json(at.getStateTail(slot, 5)), list => list.slice(-5)], [`${count} from ${from} of ${len}`, json(at.getStateSlice(slot, from, count)), list => list.slice(from, from + count)]];
  if ('getStateItemJson' in at) parts.push([`item ${one} of ${len}`, at.getStateItemJson(slot, one), list => list[one]]);
  if ('getStateItemsJson' in at) parts.push([`items ${len - 1}, 0 and ${one} of ${len}`, at.getStateItemsJson(slot, [len - 1, 0, one]), list => [list[len - 1], list[0], list[one]]]);
  return parts.map(([what, got, want]) => ({ what: `${slot}, ${what}`, got, want }));
}
export const partsFault = (parts, list) => { const bad = parts.find(({ got, want }) => canonical(got ?? null) !== canonical(want(list) ?? null)); return bad ? `${bad.what}: a read in parts differs from the whole list` : null; };

/** What is wrong with the burst's items and the field indexes of a large store. */
export function burstFaults(store, config, model) {
  const { burst, heavy, size } = config;
  if (!burst) return null;
  const calls = busyCalls(config);
  const at = 'view' in store ? store.view('main') : store;
  const parts = partsOf(at, 'busy');
  const items = at.getStateJson('busy') ?? [];
  const apartFrom = partsFault(parts, items);
  if (apartFrom) return apartFrom;
  const count = model.branches.main.states.busy ?? 0;
  if (items.length !== count) return `the busy list holds ${items.length} of ${count} items`;
  const wrong = items.findIndex((one, i) => canonical(one) !== canonical(OPS.busy.args(size, calls[i])));
  if (wrong !== -1) return `item ${wrong} of the busy list reads as another`;
  // A kill between state.bin and state-indexes.bin leaves no index, and a host registers it again. One that is there must be right.
  const find = (slot, field, value) => {
    const hits = at.queryStateIndexEq(slot, field, value, {});
    if (hits) return hits;
    rebuilt.add(`${slot}${field}`);
    at.registerStateFieldIndex(slot, field, 'string');
    return at.queryStateIndexEq(slot, field, value, {});
  };
  const want = items.filter(one => one.k === 'k0').length;
  const found = calls.length ? find('busy', '/k', 'k0')?.length : want;
  if (found !== want) return `the busy list's index finds ${found} of ${want} items`;
  for (const n of [0, 1, heavy >> 1, heavy - 1]) {
    const hits = find('heavy', '/s', wide(n));
    if (String(hits) !== String(n)) return `the large list's index finds ${hits} for item ${n}`;
  }
  return null;
}

/** What a store shows. It reads every branch, list, tree, record and count through the public API. */
export function observed(store, config, masked) {
  let found = null;
  const mask = value => {
    if (value?.n !== masked || !('id' in value)) return value;
    found = { id: value.id, seq: value.seq };
    return { ...value, id: '?', seq: '?' };
  };
  const current = store.currentBranch().name;
  const branches = {};
  for (const { name, head } of store.listBranches()) {
    if (config.crowd && name.startsWith('crowd-')) continue;
    if (!config.views) store.switchBranch(name);
    const at = config.views ? store.view(name) : store;
    // The large list is never read whole here: what it holds follows from each item's place.
    const early = ['log', 'ids', ...(config.heavy ? ['heavy'] : [])].map(slot => [slot, partsOf(at, slot)]);
    const large = { length: config.heavy, slice: (from, to = config.heavy) => Array.from({ length: Math.min(to, config.heavy) - (from < 0 ? config.heavy + from : from) }, (_, i) => heavyItem((from < 0 ? config.heavy + from : from) + i, config)) };
    const largeList = new Proxy(large, { get: (all, key) => (typeof key === 'string' && /^\d+$/.test(key) ? heavyItem(Number(key), config) : all[key]) });
    const get = slot => at.getStateJson(slot) ?? null;
    const whole = { log: get('log'), ids: get('ids'), heavy: largeList };
    const parts = early.map(([slot, taken]) => partsFault(taken, whole[slot] ?? [])).find(Boolean) ?? 'as the whole lists';
    const slots = { log: whole.log, ids: whole.ids?.map(mask) ?? null, cfg: get('cfg'),
      files: Object.fromEntries((at.getStateLen('files') === null ? [] : at.treeList('files')).map(({ path: file, ...rest }) => [file, rest])) };
    // A query by type gives up after reading four times its limit, so one on a large store starts past the filler.
    const past = config.heavy && head > config.filler ? { fromSequence: config.filler } : {};
    const records = at.query({ types: ['journal'], limit: 5000, ...past }).map(one => {
      const body = JSON.parse(one.payload.toString());
      return mask({ n: body.n, id: one.id, seq: one.sequence, sum: hash(canonical(body)) });
    });
    const index = {};
    if (config.kinds.includes('index') && slots.log) at.registerStateFieldIndex(INDEXED.slot, INDEXED.field, 'string');
    for (let k = 0; k < 5; k++) {
      index[`k${k}`] = config.kinds.includes('index') && slots.log
        ? at.queryStateIndexEq(INDEXED.slot, INDEXED.field, `k${k}`, {}).toSorted((a, b) => a - b)
        : (slots.log ?? []).flatMap((one, i) => one.k === `k${k}` ? [i] : []);
    }
    branches[name] = { slots, parts, lens: [at.getStateLen('log') ?? null, at.getStateLen('ids') ?? null, config.heavy ? at.getStateLen('heavy') ?? null : null, config.burst ? at.getStateLen('busy') ?? null : null], records, index };
  }
  if (!config.views) store.switchBranch(current);
  const strategies = Object.fromEntries(store.listStates().filter(({ id, strategy }) => strategy !== 'unknown' && !(config.crowd && id.startsWith('crowd/'))).map(({ id, strategy }) => [id, strategy]));
  return { shows: { current, strategies, branches }, heads: Object.fromEntries(store.listBranches().map(({ name, head }) => [name, head])), found };
}

/** The first difference between two values, as a path and both sides, or null. */
export function difference(want, got, at = '') {
  if (canonical(want) === canonical(got)) return null;
  if (want && got && typeof want === 'object' && typeof got === 'object' && Array.isArray(want) === Array.isArray(got)) {
    if (Array.isArray(want) && want.length !== got.length) return `${at}: ${want.length} items expected, ${got.length} found`;
    for (const key of new Set([...Object.keys(want), ...Object.keys(got)])) {
      const inner = difference(want[key], got[key], `${at}/${key}`);
      if (inner) return inner;
    }
  }
  const short = value => (canonical(value) ?? 'nothing').slice(0, 80);
  return `${at}: expected ${short(want)}, found ${short(got)}`;
}
