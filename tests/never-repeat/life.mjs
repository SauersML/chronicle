// The made-up agent. One config gives the same writes every time, whatever store they go to.
//
// `new Life(config)`, then `next()` until it returns null. Each call gives one operation, and
// `life.branches` is then what every state must hold after it, on every branch. So the agent is its
// own twin: a digest of any state at any moment comes from here, not from another store.
//
// How ten years get short: the agent lives a few days in full, evenly spread over its age, at the
// full rate and with every value at its full size. Between two of them lies a leap: the summaries
// of the skipped days arrive with one whole rewrite of the list, and nothing else of those days is
// written. So W may be read off a lived day at any age, and lists have the size of that age. What a
// leap leaves out is the number of records and moments. `SHAPES.count` covers that side: every day
// is lived, with small values.
import { createHash } from 'node:crypto';

export const SLOTS = {
  messages: { strategy: 'append_log', deltaSnapshotEvery: 50, fullSnapshotEvery: 100 },
  summaries: { strategy: 'append_log', deltaSnapshotEvery: 50, fullSnapshotEvery: 10 },
  receipts: { strategy: 'snapshot' },
  thinking: { strategy: 'snapshot' },
  framework: { strategy: 'snapshot' },
  resolutions: { strategy: 'snapshot' },
};
/** The states of this life. With `body: 'state'` each request is set as one, and its messages are text that the log holds already. */
export const slots = config => (config.body === 'state' ? { ...SLOTS, requests: { strategy: 'patch_from_log' } } : SLOTS);
/** The type of the plain records: a host keeps journals and receipts in them, which no state shows. Messages are state changes. */
export const JOURNAL = 'made-up/journal';
export const INDEXES = [['messages', '/at', 'number'], ['messages', '/from', 'string']];

const FULL = {
  seed: 1, turns: 400, summariesPerDay: 20, summaryBytes: 3500, bodyBytes: 400_000, systemBytes: 40_000, body: 'whole', sideEvery: 10, messageScale: 1,
  // entries, bytes of one entry, and what a set changes: `turn` new entries for old ones, `touch` numbers inside entries.
  receipts: { every: 4, entries: 160, bytes: 400, turn: 1 },
  thinking: { every: 5, entries: 100, bytes: 150, turn: 1 },
  framework: { every: 1, entries: 80, bytes: 1000, touch: 2 },
  resolutions: { per: 20, entries: 10_000, bytes: 300, touch: 5, turn: 1 },
};
export const AGES = { day: { days: 1, lived: 1 }, month: { days: 30, lived: 4 }, year: { days: 365, lived: 5 }, tenyears: { days: 3650, lived: 8 } };
export const SHAPES = {
  full: {},
  // Every day is lived and every value is small: what grows with the number of writes shows here.
  count: { summaryBytes: 120, bodyBytes: 4000, systemBytes: 400, messageScale: 0.1, everyDay: true,
    receipts: { every: 4, entries: 8, bytes: 80, turn: 1 }, thinking: { every: 5, entries: 4, bytes: 60, turn: 1 }, framework: { every: 1, entries: 8, bytes: 80, touch: 1 }, resolutions: { per: 20, entries: 40, bytes: 80, touch: 2, turn: 1 } },
  // A short life for the kills: every kind of write many times, in a store that is copied and read in no time.
  tiny: { turns: 30, days: 400, lived: 2, summariesPerDay: 1, bodyBytes: 60_000, systemBytes: 12_000, sideEvery: 5,
    receipts: { every: 4, entries: 40, bytes: 200, turn: 1 }, thinking: { every: 5, entries: 20, bytes: 100, turn: 1 }, framework: { every: 1, entries: 20, bytes: 400, touch: 2 }, resolutions: { per: 6, entries: 600, bytes: 200, touch: 5, turn: 1 } },
};
/** Settings for an age and a shape. `extra` overrides single ones. */
export function settings(age, shape = 'full', extra = {}) {
  const config = { ...FULL, ...AGES[age], ...SHAPES[shape], ...extra };
  return config.everyDay ? { ...config, lived: config.days } : config;
}

function random(seed) {
  let a = createHash('sha256').update(String(seed)).digest().readUInt32LE(0);
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: n => Math.floor(next() * n), pick: list => list[Math.floor(next() * list.length)] };
}
// Text of made-up words, so it packs about as well as prose does, and no long part of it comes twice.
const letters = random('words');
const WORDS = Array.from({ length: 4096 }, () => Array.from({ length: 2 + letters.int(9) }, () => 'etaoinshrdlucmfw'[letters.int(16)]).join(''));
function text(r, bytes) {
  const words = [];
  for (let have = 0; have < bytes;) { const word = WORDS[r.int(4096)]; words.push(word); have += word.length + 1; }
  return words.join(' ').slice(0, bytes);
}

const listBytes = items => {
  let size = 2 + Math.max(0, items.length - 1);
  for (const item of items) size += item.length;
  const bytes = Buffer.allocUnsafe(size);
  let at = bytes.write('[', 0, 'latin1');
  for (let i = 0; i < items.length; i++) { if (i) at += bytes.write(',', at, 'latin1'); at += bytes.write(items[i], at, 'latin1'); }
  bytes.write(']', at, 'latin1');
  return bytes;
};
const hashed = bytes => createHash('sha256').update(bytes).digest('hex').slice(0, 24);
// With `fractions` a digest has a second half, of the value with every fraction rounded to 12 digits: chronicle up to 0.8.1
// changes the last digit of some when it builds a value. That is counted apart. Everything else that differs is an error.
let halves = false;
export const readFractions = () => { halves = true; };
const rounded = bytes => Buffer.from(bytes).toString('latin1').replace(/-?\d+\.\d+/g, one => Number(one).toPrecision(12));
export const digest = bytes => (bytes == null || bytes.length <= 2 ? null : halves ? `${hashed(bytes)}:${hashed(rounded(bytes))}` : hashed(bytes));
export const onlyDigits = (one, other) => one !== other && Boolean(one?.includes(':')) && one.split(':')[1] === other?.split(':')[1];

export class Life {
  constructor(config) {
    this.config = config;
    halves = Boolean(config.fractions);
    this.r = random(config.seed);
    this.branches = { main: {} };
    this.on = 'main';
    this.sides = [];
    this.number = 0;
    this.turnsLived = 0;
    this.steps = this.live();
    // The journal draws its own chances, so that a life without one stays the life it was.
    this.j = random(`journal/${config.seed}`);
    this.entriesMade = 0;
    this.i = -1;
  }

  /** The next operation, or null at the end. */
  next() {
    const { value, done } = this.steps.next();
    if (done) return null;
    this.i++;
    return value;
  }

  /** The bytes a state holds now on a branch, or null. */
  value(state, branch = this.on) { const slot = this.branches[branch][state]; return slot ? listBytes(slot.items) : null; }
  digest(state, branch = this.on) {
    const slot = this.branches[branch][state];
    if (!slot) return null;
    slot.digest ??= digest(listBytes(slot.items));
    return slot.digest;
  }
  digests(branch = this.on) { return Object.fromEntries(Object.keys(slots(this.config)).map(state => [state, this.digest(state, branch)])); }

  /** The state's items, to be changed now. A fork shares them until one side writes. */
  change(state) {
    const states = this.branches[this.on];
    const slot = states[state];
    if (!slot) return (states[state] = { items: [] }).items;
    if (slot.shared) return (states[state] = { items: slot.items.slice() }).items;
    slot.digest = undefined;
    return slot.items;
  }

  // Operations. `fresh` counts the bytes in them that are new. A name, a number or a flag that changes counts as itself.
  append(state, item) { this.change(state).push(item); return { kind: 'append', state, item, fresh: item.length }; }
  edit(state, index, item, fresh) { this.change(state)[index] = item; return { kind: 'edit', state, index, item, fresh }; }
  set(state, fresh, why = 'set') { const at = this.on; return { kind: why, state, make: () => this.value(state, at), fresh }; }

  message(from, size) {
    const { r, config: { messageScale } } = this;
    const roll = r.next();
    // A host's list also holds a few very large messages.
    if (this.config.journal && this.j.next() < 0.06) size ??= 100_000 + this.j.int(500_000);
    const bytes = size ?? Math.ceil(messageScale * (roll < 0.7 ? 200 + r.int(800) : roll < 0.95 ? 1000 + r.int(3000) : 4000 + r.int(12_000)));
    const n = this.number++;
    const key = this.config.crowd ? `"key":"${this.key(n)}",` : '';
    return `{"id":"m${n}","at":${1_700_000_000_000 + n * 1000},"from":"${from}",${key}${this.fraction()}"text":"${text(r, bytes)}"}`;
  }
  key(n) { return `k${n}/`.padEnd(170, 'keys-of-messages/'); }
  summary() { const n = this.number++; return `{"id":"s${n}","tier":1,"merged":null,"text":"${text(this.r, this.config.summaryBytes)}"}`; }
  /** Any number with 17 digits, between 0.0001 and a billion. */
  fraction() { return this.config.fractions ? `"weight":${(this.r.next() + this.r.next() / 2 ** 32 + 2 ** -40) * 10 ** (this.r.int(12) - 3)},` : ''; }
  entry(bytes) { const n = this.number++; return `{"id":"e${n}","turn":${10_000 + this.turnsLived},${this.fraction()}"note":"${text(this.r, bytes)}"}`; }

  /** A small change to a table that is then set whole. */
  table(state) {
    const { r } = this;
    const { entries, bytes, turn = 0, touch = 0 } = this.config[state];
    const items = this.change(state);
    let fresh = 0;
    while (items.length < entries) { const one = this.entry(bytes); items.push(one); fresh += one.length; }
    for (let n = 0; n < turn; n++) { items.shift(); const one = this.entry(bytes); items.push(one); fresh += one.length; }
    for (let n = 0; n < touch; n++) { const at = r.int(items.length); items[at] = items[at].replace(/"turn":\d+/, `"turn":${10_000 + this.turnsLived}`); fresh += 5; }
    return this.set(state, fresh);
  }

  /** The request: a head that is new each time, the system text, and the window of messages. */
  request() {
    const { r, config } = this;
    this.system ??= text(r, config.systemBytes);
    this.window ??= [];
    this.windowBytes ??= 0;
    const head = `{"request":"${text(r, 200)}","turn":${this.turnsLived},"system":"`;
    const system = this.system;
    const window = this.window.slice();
    // The messages in it are in the store already, so only the head is new.
    const fresh = head.length + (this.sent ? 0 : system.length);
    this.sent = true;
    if (config.body === 'state') {
      const items = this.change('requests');
      items.splice(0, items.length, `${head.slice(0, head.lastIndexOf(','))}}`, `"${system}"`, ...window);
      return this.set('requests', fresh);
    }
    return { kind: 'body', chunked: config.body === 'chunked', make: () => Buffer.from(`${head}${system}","messages":[${window.join(',')}]}`, 'latin1'), fresh };
  }
  seen(item) {
    if (this.config.body === 'none' || this.on !== 'main') return;
    const part = `{"role":"user","content":[{"type":"text","text":${item.slice(item.indexOf('"text":') + 7)}]}`;
    (this.window ??= []).push(part);
    this.windowBytes = (this.windowBytes ?? 0) + part.length;
  }

  *turn(t) {
    const { r, config } = this;
    const side = t % config.sideEvery === config.sideEvery - 1 && this.sides.length ? this.sides.at(-1) : null;
    if (side) { this.on = side; yield { kind: 'switch', name: side, fresh: 0 }; }
    const step = function* (life, item) { life.seen(item); yield life.append('messages', item); };
    yield* step(this, this.message('person'));
    if (config.journal && this.j.next() < 0.4) yield { kind: 'sync', fresh: 0 };
    if (!side && config.body !== 'none') yield this.request();
    if (config.journal) yield* this.journal(config.journal.perTurn);
    for (let n = 0; n < Math.max(config.thinking.every, config.receipts.every); n++) {
      if (n < config.thinking.every) yield this.table('thinking');
      if (n < config.receipts.every) yield this.table('receipts');
    }
    yield* step(this, this.message('agent'));
    if (t % Math.max(1, Math.round(config.turns / config.summariesPerDay)) === 0) yield this.append('summaries', this.summary());
    if (t % config.resolutions.per === 1) yield this.table('resolutions');
    if (r.int(50) === 0) {
      const items = this.branches[this.on].messages.items;
      const at = Math.max(0, items.length - 1 - r.int(40));
      const added = text(r, 40);
      yield this.edit('messages', at, items[at].replace(/"}$/, ` ${added}"}`), added.length + 1);
    }
    if (!side && (this.windowBytes ?? 0) > config.bodyBytes) yield* this.fold();
    yield this.table('framework');
    if (side || (t + 1) % (config.syncEvery ?? 1) === 0) yield { kind: 'sync', fresh: 0 };
    if (side) { this.on = 'main'; yield { kind: 'switch', name: 'main', fresh: 0 }; }
    this.turnsLived++;
  }

  /** Journal entries as a host writes them: after a sync, before one, between two, or with none. Most are small, a few very large. */
  *journal(many) {
    const { j } = this;
    for (let k = 0; k < many; k++) {
      const how = j.next(), roll = j.next();
      const size = roll < 0.75 ? 150 + j.int(1850) : roll < 0.96 ? 5000 + j.int(55_000) : 200_000 + j.int(800_000);
      if (how < 0.4) yield { kind: 'sync', fresh: 0 };
      yield { kind: 'record', n: this.entriesMade++, text: text(j, size), fresh: size };
      if (how >= 0.25 && how < 0.65) yield { kind: 'sync', fresh: 0 };
    }
  }

  /** A host that syncs once a second syncs within a turn too: after its first writes, and at its end. */
  *syncing(steps) {
    let left = this.config.syncsPerTurn - 1;
    for (const op of steps) {
      yield op;
      if (left > 0 && ['append', 'edit', 'set', 'body'].includes(op.kind)) { left--; yield { kind: 'sync', fresh: 0 }; }
    }
  }

  /** The older half of the window goes, a summary stands for it, and ten old summaries are marked as merged into it. */
  *fold() {
    const made = this.summary();
    yield this.append('summaries', made);
    const items = this.branches[this.on].summaries.items;
    const name = /"id":"(s\d+)"/.exec(made)[1];
    const open = [];
    for (let at = items.length - 2; at >= 0 && open.length < 10; at--) if (items[at].startsWith('"merged":null', items[at].indexOf('"merged"'))) open.push(at);
    for (const at of open) yield this.edit('summaries', at, items[at].replace('"merged":null', `"merged":"${name}"`), name.length + 2);
    this.window.splice(0, this.window.length >> 1, `{"role":"user","content":[{"type":"text","text":"${text(this.r, this.config.summaryBytes)}"}]}`);
    this.windowBytes = this.window.reduce((sum, part) => sum + part.length, 0);
  }

  /** A whole rewrite: twenty summaries get another tier, and the list is set again. After a leap it also brings what was skipped. */
  rewrite(added) {
    const items = this.change('summaries');
    let fresh = 0;
    for (let n = 0; n < added; n++) { const one = this.summary(); items.push(one); fresh += one.length; }
    for (let n = 0; n < 20 && items.length; n++) { const at = this.r.int(items.length); items[at] = items[at].replace(/"tier":\d/, `"tier":${2 + this.r.int(8)}`); fresh++; }
    return this.set('summaries', fresh, added ? 'leap' : 'rewrite');
  }

  fork(name, from = this.on) {
    for (const slot of Object.values(this.branches[from])) slot.shared = true;
    this.branches[name] = { ...this.branches[from] };
    return { kind: 'fork', name, from, fresh: 0 };
  }

  *live() {
    const { config } = this;
    for (const [id, slot] of Object.entries(slots(config))) yield { kind: 'register', slot: { id, ...slot, ...(config.strategies?.[id] && { strategy: config.strategies[id] }) }, fresh: 0 };
    // With a crowd the store starts with that many short messages, each with a long key of its own that is indexed. That
    // makes the files a store saves beside its log large, as they are in a real one: some builds only then save them less often.
    if (config.crowd) {
      const items = this.change('messages');
      while (items.length < config.crowd) items.push(this.message('person', 60));
      yield this.set('messages', 0, 'leap');
      yield { kind: 'index', state: 'messages', field: '/key', type: 'string', fresh: 0 };
    }
    for (const [state, field, type] of INDEXES) yield { kind: 'index', state, field, type, fresh: 0 };
    let age = 0;
    for (let day = 0; day < config.lived; day++) {
      const then = config.lived > 1 ? Math.round(day * (config.days - 1) / (config.lived - 1)) : 0;
      const skipped = then - age - 1;
      if (skipped > 0) { yield this.rewrite(skipped * config.summariesPerDay); yield { kind: 'sync', fresh: 0 }; }
      age = then;
      yield { kind: 'day', age, fresh: 0 };
      // Each lived day has a side branch of its own. The one of the day before stays idle for good. The first day also has one that nobody ever writes to.
      const first = Math.floor(config.turns / 4);
      for (let t = 0; t < config.turns; t++) {
        if (t === first && !config.everyDay) { yield this.fork(`side-${day}`); this.sides.push(`side-${day}`); }
        if (t === first + 1 && day === 0) { yield this.fork('idle'); if (config.everyDay) { yield this.fork('side-0'); this.sides.push('side-0'); } }
        yield* config.syncsPerTurn ? this.syncing(this.turn(t)) : this.turn(t);
      }
      yield this.rewrite(0);
      yield { kind: 'sync', fresh: 0 };
    }
    yield { kind: 'end', fresh: 0 };
  }
}

const jsonOr = (store, plain, json, ...rest) => (plain in store ? store[plain](...rest) : store[json](...rest.slice(0, -1), JSON.parse(rest.at(-1))));
/** Do an operation on a store. Returns the blob's hash for a body. */
export async function apply(store, op) {
  switch (op.kind) {
    case 'append': jsonOr(store, 'appendToState', 'appendToStateJson', op.state, Buffer.from(op.item, 'latin1')); return null;
    case 'edit': store.editStateItem(op.state, op.index, Buffer.from(op.item, 'latin1')); return null;
    case 'set': case 'rewrite': case 'leap': store.setState(op.state, op.make()); return null;
    case 'body': return op.chunked ? store.storeBlobAsync(op.make(), 'application/json', { chunked: true }) : store.storeBlob(op.make(), 'application/json');
    case 'sync': store.sync(); return null;
    case 'record': store.appendJson(JOURNAL, { n: op.n, text: op.text }); return null;
    case 'switch': store.switchBranch(op.name); return null;
    case 'fork': store.createBranch(op.name, op.from); return null;
    case 'register': store.registerState(op.slot); return null;
    case 'index': if ('registerStateFieldIndex' in store) store.registerStateFieldIndex(op.state, op.field, op.type); return null;
    default: return null;
  }
}
