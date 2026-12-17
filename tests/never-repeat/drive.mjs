// One step in a process of its own: node drive.mjs <mode> <params.json>. It prints one line of JSON.
//   write   live the life, or a part of it, on a store
//   open    from open to the newest 200 messages and the current value of every state
//   touch   one append and one edit on the largest list
//   look    random earlier moments, every state compared byte for byte
//   damage  after one record was broken: what can still be read, and whether anything reads wrongly
//   check   after a kill: which moment the store shows, and whether everything synced is there
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readdirSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { JOURNAL, Life, SLOTS, apply, digest, onlyDigits, readFractions, slots } from './life.mjs';

const STATES = Object.keys(SLOTS);
const sha = bytes => createHash('sha256').update(bytes).digest('hex').slice(0, 24);
const read = path => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };
/** Bytes this process has written so far: given to the system, and sent on to the disk. */
const io = () => { const text = read('/proc/self/io'); return { given: Number(/wchar: (\d+)/.exec(text)?.[1] ?? 0), disk: Number(/\nwrite_bytes: (\d+)/.exec(text)?.[1] ?? 0) }; };
/** Bytes the whole device has been sent, the file system's own journal and everybody else on the machine included. */
const device = path => { const { dev } = statSync(path), major = (dev >> 8) & 0xfff, minor = (dev & 0xff) | ((dev >> 12) & 0xfff00); for (const line of read('/proc/diskstats').split('\n')) { const one = line.trim().split(/\s+/); if (Number(one[0]) === major && Number(one[1]) === minor) return Number(one[9]) * 512; } return 0; };
const peak = () => Math.round(Number(/VmHWM:\s+(\d+)/.exec(read('/proc/self/status'))?.[1] ?? 0) / 1024);
const resetPeak = () => { try { writeFileSync('/proc/self/clear_refs', '5'); } catch { /* not Linux */ } };
const ms = async work => { const start = performance.now(); const value = await work(); return [Math.round((performance.now() - start) * 10) / 10, value]; };
const breath = () => new Promise(resolve => setImmediate(resolve));

/** Broken on purpose: a sync returns while what was written since the sync before it is still only in this process. */
function late(store) {
  const waiting = [[]];
  const later = new Set(['appendToState', 'editStateItem', 'setState', 'registerState', 'registerStateFieldIndex', 'createBranch', 'switchBranch']);
  return new Proxy(store, {
    has: (_, key) => key in store,
    get: (_, key) => {
      if (later.has(key)) return (...args) => { waiting.at(-1).push(() => store[key](...args)); };
      if (key === 'sync') return () => { waiting.push([]); while (waiting.length > 2) for (const write of waiting.shift()) write(); store.sync(); };
      if (key === 'close') return () => { for (const write of waiting.flat()) write(); store.close(); };
      const value = store[key];
      return typeof value === 'function' ? value.bind(store) : value;
    },
  });
}
const load = path => createRequire(import.meta.url)(path).JsStore;
const at = (store, branch) => { if ('view' in store) return store.view(branch); if (store.currentBranch().name !== branch) store.switchBranch(branch); return store; };
const sizes = root => { let sum = 0, files = 0; for (const name of readdirSync(root, { recursive: true })) { const one = statSync(join(root, name), { throwIfNoEntry: false }); if (one?.isFile()) { sum += one.size; files++; } } return { sum, files }; };
const tops = root => Object.fromEntries(readdirSync(root).map(name => [name, statSync(join(root, name), { throwIfNoEntry: false })]).filter(([, one]) => one?.isFile()).map(([name, one]) => [name, [one.ino, one.size]]));

async function write({ module, store: path, config, acks, moments = 0, from = 0, out, broken, waits }) {
  const JsStore = load(module);
  const life = new Life(config);
  const chosen = new Set();
  if (moments) {
    // The same life once without a store, to know how many operations there are to choose from.
    const dry = new Life(config);
    const writes = [];
    for (let op; (op = dry.next());) if (['append', 'edit', 'set', 'rewrite'].includes(op.kind)) writes.push(dry.i);
    for (let n = 0; n < moments && n < writes.length; n++) chosen.add(writes[Math.floor((n + createHash('sha256').update(`moment/${n}`).digest().readUInt32LE(0) / 2 ** 32) * writes.length / Math.min(moments, writes.length))]);
  }
  for (let i = 0; i < from; i++) life.next();
  const log = acks ? openSync(acks, 'a') : null;
  const say = line => { if (log !== null) writeSync(log, `${line}\n`); };
  if (waits) process.stdout.write('go\n');
  let store = JsStore.openOrCreate({ path });
  if (broken === 'late') store = late(store);
  say('o');
  if (from && store.currentBranch().name !== life.on) store.switchBranch(life.on);
  const days = [], looks = [], forks = [], bodies = [];
  // What each file beside the bodies was given: all of it when it is a new file, else what it grew by. A write in place shows only as a time.
  let stood = null;
  const perFile = () => {
    const now = Object.fromEntries(readdirSync(path).map(name => [name, statSync(join(path, name), { throwIfNoEntry: false })]).filter(([, one]) => one?.isFile()));
    if (stood) for (const [name, one] of Object.entries(now)) {
      const old = stood[name], row = span.files[name] ??= { n: 0, given: 0, inPlace: 0 };
      if (old?.ino === one.ino && old.mtimeMs === one.mtimeMs && old.size === one.size) continue;
      row.n++;
      if (old?.ino !== one.ino) row.given += one.size; else if (one.size > old.size) row.given += one.size - old.size; else row.inPlace++;
    }
    stood = now;
  };
  let bodyCount = 0, span = { kinds: {} }, spanStart = io(), spanDevice = 0, leaps = { given: 0, fresh: 0 }, seconds = performance.now(), inDay = false;
  const endDay = () => {
    if (!inDay) return;
    const now = io();
    days.push({ age: span.age, given: now.given - spanStart.given, disk: now.disk - spanStart.disk, device: device(path) - spanDevice, syncs: span.syncs, files: span.files, fresh: span.fresh, kinds: span.kinds, seconds: Math.round((performance.now() - seconds) / 100) / 10, size: sizes(path), state: tops(path) });
    inDay = false;
  };
  for (let op; (op = life.next());) {
    const { i } = life;
    if (op.kind === 'leap' || op.kind === 'end') endDay();
    if (op.kind === 'day') { endDay(); span = { age: op.age, fresh: 0, syncs: 0, kinds: {}, files: {} }; stood = null; perFile(); spanDevice = device(path); spanStart = io(); seconds = performance.now(); inDay = true; continue; }
    if (op.kind === 'end') continue;
    say(`b ${i} ${op.kind}${op.state ? ` ${op.state}` : ''}`);
    const before = log === null ? io().given : 0;
    const hash = await apply(store, op);
    if (log === null) {
      const given = io().given - before;
      if (inDay) { const name = op.state ? `${op.kind} ${op.state}` : op.kind; const one = span.kinds[name] ??= { n: 0, given: 0, fresh: 0 }; one.n++; one.given += given; one.fresh += op.fresh; span.fresh += op.fresh; }
      else { leaps.given += given; leaps.fresh += op.fresh; }
    }
    if (op.kind === 'sync' && inDay) span.syncs++;
    if (inDay && ['sync', 'switch', 'fork'].includes(op.kind)) perFile();
    if (op.kind === 'sync') say(`s ${i} ${JSON.stringify(tops(path))}`);
    else say(`a ${i} ${broken ? 0 : store.currentSequence()} ${hash ?? '-'}`);
    if (op.kind === 'fork') forks.push({ name: op.name, from: op.from, i });
    if (hash && log === null && bodyCount++ % 40 === 0) bodies.push([hash, sha(op.make())]);
    if (chosen.has(i)) looks.push({ i, branch: life.on, seq: store.currentSequence(), want: life.digests() });
    if (i % 300 === 0) await breath();
  }
  say('e');
  const last = out ? Object.fromEntries(Object.keys(life.branches).map(name => [name, life.digests(name)])) : null;
  const before = io();
  store.close();
  const closing = { given: io().given - before.given, disk: io().disk - before.disk };
  say('c');
  if (log !== null) closeSync(log);
  if (out) writeFileSync(out, JSON.stringify({ config, looks, forks, bodies, last, days, leaps, closing }));
  return { ops: life.i, days, leaps, closing, size: sizes(path) };
}

function open({ module, store: path, moments }) {
  return (async () => {
    const JsStore = load(module);
    const want = JSON.parse(readFileSync(moments)).last.main;
    const before = peak();
    const [opened, store] = await ms(() => JsStore.open({ path }));
    const afterOpen = peak();
    const [tail, newest] = await ms(() => store.getStateTail('messages', 200));
    const states = {}, wrong = [], digits = [];
    const judge = (state, value) => { const got = digest(value); if (onlyDigits(got, want[state])) digits.push(state); else if (got !== want[state]) wrong.push(state); };
    if (want.messages?.includes(':')) readFractions();
    for (const state of STATES) {
      if (state === 'messages') continue;
      const [took, value] = await ms(() => store.getState(state));
      states[state] = took;
      judge(state, value);
    }
    const all = peak();
    if (!newest?.length) wrong.push('newest messages');
    const total = opened + tail + Object.values(states).reduce((sum, one) => sum + one, 0);
    judge('messages', store.getState('messages'));
    store.close();
    return { total: Math.round(total), opened, tail, states, memory: { node: before, open: afterOpen, all }, wrong, digits };
  })();
}

async function touch({ module, store: path }) {
  const JsStore = load(module);
  const store = JsStore.open({ path });
  const base = peak();
  resetPeak();
  const start = io();
  const note = Buffer.from(`{"id":"extra","tier":1,"merged":null,"text":"${'x'.repeat(3000)}"}`);
  const [append] = await ms(() => store.appendToState('summaries', note));
  const [edit] = await ms(() => store.editStateItem('summaries', 0, note));
  const [sync] = await ms(() => store.sync());
  const writes = peak();
  const given = io().given - start.given;
  store.close();
  return { append, edit, sync, given, memory: { open: base, writes } };
}

async function look({ module, store: path, moments, seconds = 1e9, count = 1000 }) {
  const JsStore = load(module);
  const { looks, forks, bodies } = JSON.parse(readFileSync(moments));
  const store = JsStore.open({ path });
  const opened = peak();
  // Three of ten moments of a parent are looked at from a branch that was made after them, which must show the same.
  const order = looks.map((one, n) => ({ ...one, rank: createHash('sha256').update(`order/${n}`).digest().readUInt32LE(0) })).sort((a, b) => a.rank - b.rank).slice(0, count);
  for (const one of order) {
    const heirs = forks.filter(fork => fork.from === one.branch && fork.i > one.i);
    if (one.rank % 10 < 3 && heirs.length) one.branch = heirs[(one.rank >>> 8) % heirs.length].name;
  }
  let silent = 0, digits = 0;
  if (looks[0]?.want && Object.values(looks[0].want).some(one => one?.includes(':'))) readFractions();
  const wrong = [], times = [], started = performance.now(), branches = new Set();
  const by = Object.fromEntries(STATES.map(state => [state, 0]));
  for (const one of order) {
    if (performance.now() - started > seconds * 1000) break;
    const handle = at(store, one.branch);
    let sum = 0;
    for (const state of STATES) {
      const t = performance.now();
      let value, error;
      try { value = handle.getStateAt(state, one.seq); } catch (problem) { error = problem.message; }
      const took = performance.now() - t;
      sum += took;
      by[state] += took;
      if (!error && onlyDigits(digest(value), one.want[state])) digits++;
      else if (error || digest(value) !== one.want[state]) { if (!error) silent++; wrong.push(`${state} on ${one.branch} at ${one.seq} (operation ${one.i}): ${error ?? (value ? 'other bytes' : 'nothing')}`); }
    }
    times.push(sum);
    branches.add(one.branch);
    await breath();
  }
  const bad = [];
  for (const [hash, want] of bodies) { let value, error; try { value = store.getBlob(hash); } catch (problem) { error = problem.message; } if (!value || sha(value) !== want) { if (!error) silent++; bad.push(`${hash}: ${error ?? (value ? 'other bytes' : 'missing')}`); } }
  times.sort((a, b) => a - b);
  const memory = peak();
  store.close();
  return { looks: times.length, of: order.length, branches: branches.size, wrong: wrong.length, silent, digits, first: wrong.slice(0, 5), bodies: bodies.length, badBodies: bad.length, firstBody: bad.slice(0, 3),
    median: Math.round(times[times.length >> 1] ?? 0), slowest: Math.round(times.at(-1) ?? 0), mean: Object.fromEntries(Object.entries(by).map(([state, sum]) => [state, Math.round(sum / times.length * 10) / 10])), memory: { open: opened, looks: memory } };
}

/** One record of this store is broken. What do its states and its earlier moments still give? */
async function damage({ module, store: path, moments, count = 100 }) {
  const JsStore = load(module);
  const { looks, last } = JSON.parse(readFileSync(moments));
  let store;
  try { store = JsStore.open({ path }); } catch (error) { return { refuses: error.message }; }
  const seen = { now: { of: 0, lost: {} }, then: { of: 0, lost: {} }, wrong: [], first: null };
  const ask = (part, state, want, get, where) => {
    part.of++;
    let value, error;
    try { value = get(); } catch (problem) { error = problem.message; }
    if (error) { part.lost[state] = (part.lost[state] ?? 0) + 1; seen.first ??= `${state} ${where}: ${error}`; } else if (digest(value) !== want) seen.wrong.push(`${state} ${where}`);
  };
  for (const [branch, wants] of Object.entries(last)) { const handle = at(store, branch); for (const state of STATES) if (wants[state]) ask(seen.now, state, wants[state], () => handle.getState(state), `on ${branch}`); }
  for (let n = 0; n < count; n++) {
    const one = looks[Math.floor((n + 0.5) * looks.length / count)];
    if (!one) break;
    const handle = at(store, one.branch);
    for (const state of STATES) ask(seen.then, state, one.want[state], () => handle.getStateAt(state, one.seq), `on ${one.branch} at ${one.seq}`);
    await breath();
  }
  try { store.close(); } catch (error) { seen.closing = error.message; }
  return seen;
}

/** What the acknowledgements say: `done` operations with their sequence and blob, the last sync, and what had begun. */
export function acknowledged(lines) {
  const seqs = new Map(), bodies = new Map();
  let begun = -1, acked = -1, synced = -1, files = null, opened = false, ended = false, closed = false, kind = 'open';
  for (const line of lines) {
    const [mark, i, ...rest] = line.split(' ');
    if (mark === 'o') { opened = true; kind = 'first step'; }
    else if (mark === 'b') { begun = Number(i); kind = rest[0]; }
    else if (mark === 'a') { acked = Number(i); if (Number(rest[0])) seqs.set(acked, Number(rest[0])); if (rest[1] !== '-') bodies.set(acked, rest[1]); kind = 'between'; }
    else if (mark === 's') { acked = synced = Number(i); files = JSON.parse(rest.join(' ')); kind = 'between'; }
    else if (mark === 'e') { ended = true; kind = 'close'; }
    else if (mark === 'c') { closed = true; synced = acked; kind = 'closed'; }
    // A resumed run starts again after the moment that its check found, and what it writes from there replaces what was said before.
    else if (mark === 'r') { const back = Number(i); begun = acked = back; files = null; for (const n of [...seqs.keys()]) if (n > back) seqs.delete(n); for (const n of [...bodies.keys()]) if (n > back) bodies.delete(n); synced = Math.max(synced, back); }
  }
  return { seqs, bodies, begun, acked, synced, files, opened, ended, closed, kind };
}

/** The store must show the life as it stood at one moment, no earlier than the last sync and no later than the operation in flight. */
/** The check, and beside it a second witness that reads no state: by how much the newest record number of all branches lies below the promised one. */
export async function check(params) {
  const seen = {}, result = await checked(params, seen);
  return { ...result, ...(seen.behind > 0 && { behind: seen.behind }), ...(seen.tells && { tells: seen.tells }), ...(seen.entriesGone && { entriesGone: seen.entriesGone }), ...(seen.unreadable?.length && { unreadable: seen.unreadable }) };
}
async function checked({ module, store: path, config, acks, lines = readFileSync(acks, 'utf8').split('\n').filter(Boolean), history = 12, power = false }, seen) {
  const JsStore = load(module);
  const said = acknowledged(lines), states = Object.keys(slots(config));
  let store;
  try { store = JsStore.open({ path }); } catch (error) {
    return said.synced < 0 && !said.opened ? { unborn: error.message } : { bad: `it does not open: ${error.message}` };
  }
  try {
    // A build may say by itself that something saved is missing.
    seen.tells = store.recovery?.()?.missing;
    const listed = store.listBranches(), names = listed.map(one => one.name).sort();
    seen.behind = Math.max(0, ...[...said.seqs].filter(([i]) => i <= said.synced).map(([, seq]) => seq)) - Math.max(0, ...listed.map(one => Number(one.head)));
    const found = {};
    for (const name of names) {
      const handle = at(store, name);
      found[name] = {};
      for (const state of states) {
        let value;
        try { value = handle.getState(state); } catch (error) { if (!/not (registered|found)|unknown state/i.test(error.message)) return { bad: `${state} on ${name} can't be read: ${error.message}` }; }
        found[name][state] = digest(value);
      }
    }
    const life = new Life(config);
    const past = [];
    const pick = [...said.seqs.keys()].filter(i => i <= said.synced);
    const wanted = new Set(Array.from({ length: Math.min(history, pick.length) }, (_, n) => pick[createHash('sha256').update(`${said.begun}/${n}`).digest().readUInt32LE(0) % pick.length]));
    const bodies = new Map();
    const same = () => names.length === Object.keys(life.branches).length && names.every(name => life.branches[name] && states.every(state => life.digest(state, name) === found[name][state]));
    let match = null, near = null;
    const entries = [];
    if (said.synced < 0 && same()) match = -1;
    for (let op; life.i < said.begun && (op = life.next());) {
      if (wanted.has(life.i)) past.push({ i: life.i, seq: said.seqs.get(life.i), branch: life.on, want: life.digests() });
      if (op.kind === 'body' && (said.bodies.has(life.i) || life.i === said.begun)) bodies.set(life.i, op.make());
      if (op.kind === 'record' && life.i <= said.synced) entries.push({ i: life.i, n: op.n, want: digest(Buffer.from(op.text)) });
      if (life.i >= said.synced && same()) match = life.i;
      if (life.i === said.synced) near = names.flatMap(name => states.filter(state => life.branches[name] && life.digest(state, name) !== found[name][state]).map(state => `${state} on ${name}`));
    }
    // Journal entries show in no state, so each promised one is looked for by itself.
    // One that can't be read is named and doesn't end the look: a promised one is missing below in any case.
    if (config.journal) {
      const there = new Map();
      seen.unreadable = [];
      for (const id of store.getRecordIdsByType(JOURNAL)) {
        const record = store.getRecord(id);
        try { const one = JSON.parse(record.payload); there.set(one.n, digest(Buffer.from(one.text))); } catch (error) { seen.unreadable.push({ id, sequence: record.sequence, bytes: record.payload.length, why: error.message }); }
      }
      const other = entries.find(one => there.has(one.n) && there.get(one.n) !== one.want);
      if (other) return { bad: `the journal entry of operation ${other.i} reads as other bytes` };
      seen.entriesGone = entries.filter(one => !there.has(one.n)).length;
    }
    if (match === null) return { bad: `it shows no moment from the last sync (${said.synced}) to the operation in flight (${said.begun}, ${said.kind}). Other than at the last sync: ${near?.slice(0, 6).join(', ')}; branches ${names.join(' ')}` };
    if (seen.entriesGone) return { bad: `${seen.entriesGone} journal entries are missing that were written before the last sync (${said.synced}), and every state is right` };
    // What a build puts off saving it must build again from the log, the field indexes included.
    let indexes = null;
    if (config.crowd && match >= 20) for (const name of [names.at(-1), 'main']) {
      const handle = at(store, name);
      const messages = JSON.parse(handle.getState('messages'));
      const some = [0, messages.length >> 1, ...Array.from({ length: 12 }, (_, n) => messages.length - 1 - n)];
      const ask = (field, value) => handle.queryStateIndexEq('messages', field, value, {});
      indexes ??= 'as left';
      if (some.some(i => !ask('/key', messages[i].key))) { indexes = 'made again'; handle.registerStateFieldIndex('messages', '/key', 'string'); }
      for (const i of some) { const hits = ask('/key', messages[i].key); if (String(hits) !== String(i)) return { bad: `the index of ${name} finds message ${i} at ${hits}` }; }
    }
    for (const one of past) for (const state of states) {
      let value, error;
      try { value = at(store, one.branch).getStateAt(state, one.seq); } catch (problem) { error = problem.message; }
      if (error || digest(value) !== one.want[state]) return { bad: `${state} on ${one.branch} at the earlier moment ${one.seq} (operation ${one.i}): ${error ?? (value ? 'other bytes' : 'nothing')}` };
    }
    // A body whose store had returned must be there. One in flight may be missing, but not wrong, and must go in again.
    let inflight = null, softBodies = 0;
    const some = [...bodies].slice(-25);
    for (const [i, want] of some) {
      const name = said.bodies.get(i);
      if (name) {
        let value, error;
        try { value = store.getBlob(name); } catch (problem) { error = problem.message; }
        if (power && i > said.synced && !value?.equals(want)) { softBodies++; continue; }
        if (!value || !value.equals(want)) return { bad: `the body of operation ${i}, acknowledged${i <= said.synced ? ' and synced' : ''}, reads as ${error ?? (value ? 'other bytes' : 'nothing')}` };
      } else {
        const again = config.body === 'chunked' ? await store.storeBlobAsync(want, 'application/json', { chunked: true }) : store.storeBlob(want, 'application/json');
        if (!store.getBlob(again)?.equals(want)) return { bad: `the body in flight, stored again after the kill, reads as other bytes` };
        inflight = 'stored again';
      }
    }
    if (store.currentBranch().name !== 'main' && !('view' in store)) store.switchBranch('main');
    store.close();
    return { match, unsyncedLost: said.acked - match > 0 ? said.acked - match : 0, past: past.length, bodies: some.length, inflight, softBodies, indexes };
  } catch (error) {
    return { bad: `reading it failed: ${error.message}` };
  }
}

async function openClose({ module, store: path }) {
  const JsStore = load(module);
  process.stdout.write('go\n');
  JsStore.open({ path }).close();
  return {};
}

const MODES = { write, open, touch, look, damage, check, 'open-close': openClose };
if (process.argv[1]?.endsWith('drive.mjs')) {
  const params = JSON.parse(readFileSync(process.argv[3], 'utf8'));
  if (params.store && process.argv[2] !== 'write' && process.argv[2] !== 'check' && !existsSync(params.store)) throw new Error(`no store at ${params.store}`);
  console.log(JSON.stringify(await MODES[process.argv[2]](params)));
}
