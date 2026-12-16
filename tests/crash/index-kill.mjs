// Kills a store that saves its record index in records.idx, and reads every record by ID after each kill.
//   node index-kill.mjs --new <package> [--others <package>]... [--was <package with the old index format>]...
//     [--seeds 1-24] [--cycles 30] [--expect-bad]
// Sizes run from a few bytes to several MB. Many kills come right after a record that is longer than all before it, since
// a read takes in no more than the longest record that the store knows of, and others come while records.idx is written.
// After each kill two opens in a row must give every record that was acknowledged, and the one in flight whole or not at all.
// A build with small blocks (see builds.py) saves its index often enough for a kill to land there.
// `--others` are builds that take a turn now and then and don't know the file. `--was` makes stores whose records.idx has the
// earlier format. `--expect-bad` is for a build that was broken on purpose: the run then passes only if a fault is found.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, truncateSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { crc32 } from 'node:zlib';
import { load, rng } from './model.mjs';

const HERE = fileURLToPath(import.meta.url);
const TYPES = ['a', 'mixed', `long-${'t'.repeat(300)}`];
const TOP = 5_000_000;
const body = (seed, i, size) => Buffer.alloc(size, createHash('sha256').update(`${seed}/${i}`).digest());
const same = (a, b) => a.length === b.length && a.every((one, i) => one === b[i]);
const long = one => one.size + 8 * (one.causes.length + one.links.length) + one.type.length;
const idx = store => join(store, 'records.idx');

/** What was acknowledged, from the file that the writer keeps, and the call that had not returned. */
function past(acks) {
  const all = existsSync(acks) ? readFileSync(acks, 'utf8').split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return {}; } }) : [];
  const records = [];
  const items = [];
  let [next, open, longest] = [0, null, null];
  for (const line of all) {
    if (line.b !== undefined) { open = line; next = line.b + 1; }
    if (line.lost !== undefined) open = null;
    if (line.a === undefined) continue;
    const one = { ...open, ...line, i: line.a };
    if (one.kind === 'record') { records.push(one); if (!longest || long(one) > long(longest)) longest = one; }
    if (one.kind === 'item') items.push(one);
    open = null;
  }
  return { records, items, next, open, longest, faults: all.filter(line => line.x) };
}

// ---- The writer: it works until it is killed, or for `ops` calls and then closes.
function writer(config) {
  const JsStore = load(config.module);
  const acks = openSync(config.acks, 'a');
  const say = line => { const text = `${JSON.stringify(line)}\n`; writeSync(acks, text); return text; };
  const tell = text => { try { writeSync(1, text); } catch { /* the parent is only a clock */ } };
  let { records, next, longest } = past(config.acks);
  const store = config.create ? JsStore.create({ path: config.store }) : JsStore.open({ path: config.store });
  if (config.create || !store.listStates().some(({ id }) => id === 's')) store.registerState({ id: 's', strategy: 'append_log', deltaSnapshotEvery: 7, fullSnapshotEvery: 3 });
  tell(say({ o: 1 }));
  const reread = (one, when) => {
    try {
      const got = store.getRecord(one.id);
      if (!got || !got.payload.equals(body(config.seed, one.i, one.size))) say({ x: `${when}, record ${one.id} of ${one.size} bytes reads as ${got ? 'another' : 'nothing'}` });
    } catch (error) { say({ x: `${when}, record ${one.id} of ${one.size} bytes was refused: ${error.message}`.slice(0, 300) }); }
  };
  for (let n = 0; n < config.ops; n++, next++) {
    const r = rng(config.seed, next);
    const last = config.die?.at === n;
    const pick = r.next();
    const kind = last ? 'record' : pick < 0.15 ? 'sync' : pick < 0.28 ? 'item' : 'record';
    const op = { b: next, kind };
    if (kind === 'record') {
      const most = longest ? long(longest) : 2000;
      const grow = r.next() < (most < TOP ? 0.12 : 0.03) || last;
      op.type = r.pick(TYPES);
      const some = count => [...new Set(Array.from({ length: Math.min(count, records.length) }, () => r.int(records.length)))].map(at => records[at].id);
      // Now and then the links make up most of a record, and of its row in the index.
      op.causes = r.int(6) === 0 ? some(1 + r.int(3)) : [];
      op.links = r.int(40) === 0 ? some(2000) : r.int(8) === 0 ? some(2) : [];
      const top = r.next() < 0.8 ? 64_000 : r.next() < 0.75 ? 1_000_000 : TOP;
      op.size = grow ? most + 1 + (most < TOP ? r.int(most) : r.int(500)) : Math.min(Math.floor(3 * Math.exp(r.next() * Math.log(top / 3))), most);
    }
    tell(say(op));
    if (kind === 'sync') store.sync();
    let got = {};
    if (kind === 'item') got = store.appendToStateJson('s', { i: next, t: 'x'.repeat(r.int(200)) });
    if (kind === 'record') {
      const bytes = body(config.seed, next, op.size);
      got = op.causes.length || op.links.length ? store.appendWithLinks(op.type, bytes, { causedBy: op.causes, linkedTo: op.links }) : store.append(op.type, bytes);
    }
    if (last && config.die.before) process.kill(process.pid, 'SIGKILL');
    say({ a: next, id: got.id, seq: got.sequence, end: statSync(join(config.store, 'records.log')).size });
    if (last && !config.die.sync) process.kill(process.pid, 'SIGKILL');
    if (kind === 'record') {
      const one = { ...op, i: next, id: got.id };
      records.push(one);
      if (!longest || long(one) > long(longest)) { longest = one; reread(one, 'right after its append'); }
    }
    if (last) { store.sync(); process.kill(process.pid, 'SIGKILL'); }
    // After a sync the records come from the file again, where the limit counts.
    if (kind === 'sync' && longest) { reread(longest, 'after a sync'); reread(records.at(-1), 'after a sync'); }
    if (records.length && r.int(4) === 0) reread(r.pick(records), 'while it worked');
  }
  store.close();
  say({ closed: 1 });
}

// ---- The reader: opens the store, compares all of it, and closes it or is killed in its turn.
function reader(config) {
  const { records, items, open, longest } = past(config.acks);
  const said = { records: records.length };
  const fail = (what, detail) => { said.wrong ??= `${what}: ${detail}`; };
  let store;
  try { store = load(config.module).open({ path: config.store }); } catch (error) { said.wrong = `the store refuses to open: ${error.message}`.slice(0, 400); }
  if (store) try {
    said.from = store.stats().logCheckedFrom;
    if (longest && said.from !== undefined) said.longestAfter = longest.end > said.from;
    const matches = (got, one) => got && got.recordType === one.type && got.payload.equals(body(config.seed, one.b ?? one.i, one.size)) && same(got.causedBy, one.causes) && same(got.linkedTo, one.links);
    for (const one of records) {
      let got;
      try { got = store.getRecord(one.id); } catch (error) { fail('a good record is refused', `${one.id} of ${one.size} bytes, ${error.message}`.slice(0, 300)); continue; }
      if (!got) fail('a record is missing', `${one.id} of ${one.size} bytes`);
      else if (!matches(got, one) || got.sequence !== one.seq) fail('a record reads as another', `${one.id} of ${one.size} bytes`);
    }
    // The lists by type may hold one more: the record whose append had not returned.
    const known = new Set(records.map(one => one.id));
    const extra = TYPES.flatMap(type => store.getRecordIdsByType(type)).filter(id => !known.has(id));
    const listed = TYPES.reduce((sum, type) => sum + store.getRecordIdsByType(type).length, 0);
    if (listed - extra.length !== records.length) fail('the lists by type are short', `${listed - extra.length} of ${records.length}`);
    if (extra.length > 1 || (extra.length && open?.kind !== 'record')) fail('records that nobody wrote', extra.slice(0, 5));
    else if (extra.length) {
      const got = store.getRecord(extra[0]);
      if (matches(got, open)) said.landed = { id: got.id, seq: got.sequence, end: statSync(join(config.store, 'records.log')).size };
      else fail('the record in flight is there in part', extra[0]);
    }
    for (const one of items) if (!store.getRecord(one.id)) fail('the record of a list item is missing', one.id);
    const shown = (store.getStateJson('s') ?? []).map(one => one.i);
    const want = items.map(one => one.i);
    if (open?.kind === 'item' && shown.length === want.length + 1 && shown.at(-1) === open.b) said.landed = { end: statSync(join(config.store, 'records.log')).size, id: store.getRecordIdsByType('state_update').at(-1) };
    else if (!same(shown, want)) fail('the list differs', `${shown.length} items, ${want.length} expected`);
    // What the saved rows hold beside the offset: causes, links and the order on the branch.
    const back = field => { const map = new Map(); for (const one of records) for (const id of one[field]) map.set(id, [...(map.get(id) ?? []), one.id]); return map; };
    for (const [field, call] of [['causes', 'getEffects'], ['links', 'getLinksTo']]) for (const [id, from] of back(field)) {
      const got = store[call](id).filter(one => known.has(one));
      if (!same(got, from)) { fail(`${call} differs`, `record ${id}: ${got.length} found, ${from.length} expected`); break; }
    }
    for (const at of [0.1, 0.5, 0.9].map(part => Math.floor(records.length * part))) {
      const part = records.slice(at, at + 20);
      if (!part.length) continue;
      const got = store.query({ fromSequence: part[0].seq, toSequence: part.at(-1).seq, limit: 1000 }).filter(one => known.has(one.id)).map(one => one.id);
      if (!same(got, part.map(one => one.id))) fail('a query by sequence differs', `from ${part[0].seq}`);
    }
  } catch (error) { fail('a read failed', `${error.message}`.slice(0, 300)); }
  writeSync(1, JSON.stringify(said));
  if (config.killed) process.kill(process.pid, 'SIGKILL');
  try { store?.close(); } catch (error) { writeSync(1, `\n${JSON.stringify({ wrong: `close failed: ${error.message}` })}`); }
}

if (process.argv[2] === '--writer') { writer(JSON.parse(readFileSync(process.argv[3], 'utf8'))); process.exit(0); }
if (process.argv[2] === '--reader') { reader(JSON.parse(readFileSync(process.argv[3], 'utf8'))); process.exit(0); }

// ---- The parent.
const { values: options } = parseArgs({ options: { new: { type: 'string' }, others: { type: 'string', multiple: true, default: [] }, was: { type: 'string', multiple: true, default: [] },
  seeds: { type: 'string', default: '1-24' }, cycles: { type: 'string', default: '30' }, 'expect-bad': { type: 'boolean', default: false } } });
const NEW = realpathSync(options.new);
const [OTHERS, WAS] = [options.others, options.was].map(list => list.map(path => realpathSync(path)));
const [first, last = first] = options.seeds.split('-').map(Number);
const LINUX = process.platform === 'linux';
const base = realpathSync(mkdtempSync(join(tmpdir(), 'chronicle-index-')));
process.on('exit', () => rmSync(base, { recursive: true, force: true }));
const outcomes = {};
const note = (name, by = 1) => { outcomes[name] = (outcomes[name] ?? 0) + by; };
let bad = 0;
const fault = (name, detail) => { note(`BAD ${name}`); if (++bad <= 20) console.log(`BAD ${name} ${JSON.stringify(detail)}`); };

/** The blocks of records.idx that are whole, and what follows them. */
function blocks(store) {
  if (!existsSync(idx(store))) return { ends: [], rest: 0, magic: null };
  const bytes = readFileSync(idx(store));
  const ends = [];
  let at = 0;
  while (at + 12 <= bytes.length) {
    const end = at + 12 + bytes.readUInt32LE(at + 4);
    if (bytes.toString('latin1', at, at + 3) !== 'RIX' || end > bytes.length || crc32(bytes.subarray(at + 12, end)) !== bytes.readUInt32LE(at + 8)) break;
    ends.push(at = end);
  }
  return { ends, rest: bytes.length - at, magic: bytes.length > 3 ? bytes[3] : null };
}

let files = 0;
/** One turn of the writer. `mode` says when it dies; gives back whether it was killed. */
function turn(it, module, mode, r) {
  const ops = 40;
  const config = { ...it, module, ops, create: !existsSync(it.store) };
  if (mode === 'longest') config.die = { at: r.int(25), before: r.int(4) === 0, sync: r.int(3) === 0 };
  const file = join(it.dir, `turn-${++files}.json`);
  writeFileSync(file, JSON.stringify(config));
  // The kill comes just before a chosen call on records.idx. The first openat is the load at the open.
  const wrap = mode === 'call' ? ['strace', '-f', '-o', '/dev/null', '-P', idx(it.store), ...(call => ['-e', `trace=${call}`, '-e', `inject=${call}:signal=SIGKILL:when=${1 + r.int(4)}`])(r.pick(['openat', 'ftruncate', 'lseek', 'write', 'close']))] : [];
  const [command, ...args] = [...wrap, process.execPath, HERE, '--writer', file];
  const errors = openSync(`${file}.err`, 'w');
  return new Promise(resolve => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', errors] });
    closeSync(errors);
    const until = mode === 'random' ? r.int(ops) : null;
    const onSync = mode === 'sync';
    let left = 1 + r.int(4);
    let calls = 0;
    const kill = () => { const wait = r.pick([0, 0, r.next() * 2, r.next() * 8]); if (wait) setTimeout(() => child.kill('SIGKILL'), wait); else child.kill('SIGKILL'); };
    if (mode === 'opening') setTimeout(() => child.kill('SIGKILL'), 20 + r.int(120));
    child.stdout.on('data', data => {
      for (const line of data.toString().split('\n').filter(Boolean)) {
        if (until !== null && calls++ === until) kill();
        if (onSync && line.includes('"sync"') && --left === 0) kill();
      }
    });
    child.on('close', (status, signal) => {
      // A process that strace ran ends strace the same way.
      const killed = signal === 'SIGKILL' || status === 137;
      if (!killed && status) fault('a call threw', { seed: it.seed, mode, error: readFileSync(`${file}.err`, 'utf8').slice(0, 600) });
      resolve(killed);
    });
  });
}

function read(it, module, killed) {
  const file = join(it.dir, `read-${++files}.json`);
  writeFileSync(file, JSON.stringify({ ...it, module, killed }));
  const { stdout, stderr, status, signal } = spawnSync(process.execPath, [HERE, '--reader', file], { encoding: 'utf8', maxBuffer: 1 << 26, timeout: 240_000 });
  try { return Object.assign({}, ...stdout.split('\n').filter(Boolean).map(line => JSON.parse(line)), stdout ? {} : { wrong: 'nothing said' }); } catch { return { wrong: `the reader ended with ${signal ?? status}: ${stderr.slice(0, 300)}` }; }
}

/** Finds out whether the call that a kill stopped is in the log, before other calls follow it. The reader is killed too, so it saves nothing. */
function settle(it, module, about) {
  const { open } = past(it.acks);
  const got = read(it, module, true);
  if (got.wrong) { fault(got.wrong.split(':')[0], { seed: it.seed, ...about, records: got.records, wrong: got.wrong }); return false; }
  if (open) appendFileSync(it.acks, `\n${JSON.stringify(got.landed ? { a: open.b, ...got.landed } : { lost: open.b })}\n`);
  if (open?.kind === 'record' && got.landed) note('records that the earlier build wrote and never acknowledged, found again');
  return true;
}

/** Two opens in a row. The first may be killed once it has read everything. Gives back both, or null after a fault. */
function look(it, about, r, module = NEW) {
  const { open } = past(it.acks);
  const { magic } = blocks(it.store);
  const one = read(it, module, r.int(5) < 2);
  if (magic === 1 && one.from > 0) fault('an index of the earlier format was used', { seed: it.seed, ...about, from: one.from });
  if (magic === 1 && one.from === 0) note('opens that found the earlier format and read the whole log');
  if (!one.wrong && open) appendFileSync(it.acks, `\n${JSON.stringify(one.landed ? { a: open.b, ...one.landed } : { lost: open.b })}\n`);
  const two = one.wrong ? one : read(it, NEW, false);
  if (two.wrong || two.landed) { fault(two.wrong?.split(':')[0] ?? 'the second open shows more', { seed: it.seed, ...about, open: one.wrong ? 1 : 2, records: one.records, wrong: two.wrong }); return null; }
  note('opens after which every record was right', 2);
  note('records read by ID', one.records + two.records);
  for (const got of [one, two]) {
    if (got.from > 0) note('opens that began at the saved index');
    if (got.from > 0 && got.longestAfter) note('opens where the longest record lies after the saved index');
  }
  return [one, two];
}

function begin(seed, name) {
  const dir = join(base, `${name}-${seed}`);
  mkdirSync(dir);
  return { seed: `${name}/${seed}`, dir, store: join(dir, 'store'), acks: join(dir, 'acks') };
}
function finish(it) {
  for (const { x } of past(it.acks).faults) fault('the open store read a record wrongly', { seed: it.seed, x });
  rmSync(it.dir, { recursive: true, force: true });
}

for (let seed = first; seed <= last; seed++) {
  const it = begin(seed, 'kill');
  const r = rng(it.seed, -1);
  let made = false;
  for (let cycle = 0; cycle < Number(options.cycles); cycle++) {
    const mode = !made ? 'closes' : r.pick(['random', 'random', 'sync', 'sync', 'longest', 'longest', 'longest', 'opening', ...(LINUX ? ['call', 'call', 'call'] : []), 'closes']);
    // A build that knows no records.idx adds to the log and leaves the file as it was.
    const other = made && OTHERS.length && r.int(10) === 0 ? r.pick(OTHERS) : null;
    const killed = await turn(it, other ?? NEW, other && mode === 'call' ? 'random' : mode, r);
    made = true;
    note(killed ? `kills, ${mode}` : `turns that ended by themselves, ${mode}`);
    if (other) note('turns of a build without records.idx');
    let state = blocks(it.store);
    if (killed && state.rest) note('kills that left a part of a block');
    let cut;
    if (state.ends.length && r.int(3) === 0) {
      // What a write leaves that stopped part way: it goes in order, so any length of the last block.
      const from = state.ends.at(-2) ?? 0;
      cut = from + r.int(r.int(3) ? state.ends.at(-1) - from : 13);
      truncateSync(idx(it.store), Math.min(cut, state.ends.at(-1) - 1));
      note('last block cut part way');
    }
    if (!look(it, { cycle, mode, ...(other && { other }), ...(cut !== undefined && { cut }) }, r)) break;
    state = blocks(it.store);
    outcomes['most blocks in one records.idx'] = Math.max(outcomes['most blocks in one records.idx'] ?? 0, state.ends.length);
  }
  const { longest } = past(it.acks);
  outcomes['longest record, bytes'] = Math.max(outcomes['longest record, bytes'] ?? 0, longest?.size ?? 0);
  finish(it);
}

// Stores whose records.idx has the earlier format: the first whole open reads all of the log, and writes the file again.
for (const was of WAS) for (let seed = first; seed <= last; seed++) for (const tail of [false, true]) {
  const it = begin(`${seed}-${WAS.indexOf(was)}-${tail}`, 'format');
  const r = rng(it.seed, -1);
  const about = { was, tail };
  const old = () => { const { magic } = blocks(it.store); if (magic === 1) return true; fault('the test made no index of the earlier format', { ...about, magic }); return false; };
  const grown = () => existsSync(join(it.store, 'records.log')) && statSync(join(it.store, 'records.log')).size > 3 << 20;
  while (!grown()) await turn(it, was, 'closes', r);
  if (tail) await turn(it, was, 'longest', r);
  let fine = settle(it, was, { ...about, when: 'the earlier build, killed' }) && old();
  // Kills during the first opens: the file may be left as it was, half new, or new in part.
  for (let n = r.int(4); fine && n > 0; n--) { if (await turn(it, NEW, r.pick(LINUX ? ['opening', 'call'] : ['opening']), r)) note('kills in the first opens after the earlier format'); fine = Boolean(look(it, { ...about, when: 'after a killed first open' }, r)); }
  const got = fine && look(it, { ...about, when: 'first opens' }, r);
  if (got) {
    const { magic } = blocks(it.store);
    const next = read(it, NEW, false);
    if (magic !== 2 || !(next.from > 0) || next.wrong) fault('the file was not written again', { ...about, magic, from: next.from, wrong: next.wrong });
    else note('files written again, and used by the next open');
    // Back to the earlier build, which must not trust the new file, and forth again.
    if (await turn(it, NEW, 'longest', r) && look(it, { ...about, when: 'worked on' }, r)) {
      await turn(it, was, r.pick(['random', 'longest', 'closes']), r);
      if (look(it, { ...about, when: 'back in the earlier build' }, r, was)) note('stores that went to the earlier build and back');
    }
  }
  finish(it);
}

console.log(`${Object.entries(outcomes).toSorted(([a], [b]) => a.localeCompare(b)).map(([name, n]) => `${String(n).padStart(8)}  ${name}`).join('\n')}`);
if (options['expect-bad']) { console.log(bad ? `control: this build was broken on purpose, and ${bad} faults were found` : 'BAD control: this build was broken on purpose, and nothing was found'); process.exit(bad ? 0 : 1); }
if (LINUX && Number(options.cycles) > 1 && !outcomes['kills, call']) { console.log('BAD the kills before a call on records.idx never came'); process.exit(1); }
if (WAS.length && !outcomes['opens that found the earlier format and read the whole log']) { console.log('BAD no open ever met the earlier format'); process.exit(1); }
process.exit(bad ? 1 : 0);
