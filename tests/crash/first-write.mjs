// The first write to a list that was just read from a full snapshot or a Set reads the whole list again before it returns.
// This kills the process inside and right after that write, fails a read inside it, and reads and writes lists that a release
// before 0.3.0 left, whose records are JSON. Linux only, it needs strace:
//   node first-write.mjs --new <package> --beside <package> --old <package before 0.3.0> [--seeds 1-4] [--cycles 14] [--items 50000]
// Every store is read by --new and by --beside after each kill, and both must show each write that returned.
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { hash, load, rng } from './model.mjs';

const LIST = 'list';
// A list is a row of numbers, and each number stands for one item. Every third item is spelled as serde_json would not spell it.
const words = n => `a${n}/`.padEnd(20 + (n * 37) % 400, 'p');
const raw = n => (n % 3 ? `{"f":1.5,"k":"k${n % 5}","n":${n},"t":"${words(n)}"}` : `{ "t":"\\u0061${words(n).slice(1)}", "n" : ${n},"f":1.50, "k":"k${n % 5}" }`);
const text = list => Buffer.from(`[ ${list.map(raw).join(' , ')} ]`);
const same = (got, n) => got !== null && typeof got === 'object' && got.n === n && got.f === 1.5 && got.k === `k${n % 5}` && got.t === words(n) && Object.keys(got).length === 4;
const json = bytes => (bytes === null || bytes === undefined ? [] : JSON.parse(bytes.toString()));
function differs(got, want) {
  if (got.length !== want.length) return `${got.length} items instead of ${want.length}`;
  const at = got.findIndex((one, i) => !same(one, want[i]));
  return at === -1 ? null : `place ${at} of ${want.length} holds ${JSON.stringify(got[at])?.slice(0, 60)}, not item ${want[at]}`;
}
const one = (got, n) => (n === undefined ? ((got ?? null) === null ? null : 'an item past the end') : same(got ?? null, n) ? null : `${JSON.stringify(got)?.slice(0, 60)} instead of item ${n}`);

const READS = {
  slice(at, slot, l, r) {
    for (const [from, count] of [[0, 3], [r.int(l.length + 1), 1 + r.int(300)], [Math.max(0, l.length - 2), 9], [l.length, 4]]) {
      const fault = differs(json(at.getStateSlice(slot, from, count)), l.slice(from, from + count));
      if (fault) return `${count} from ${from}: ${fault}`;
    }
    return null;
  },
  item(at, slot, l, r) {
    for (const i of [r.int(l.length), 0, l.length - 1, l.length, r.int(l.length)]) { const fault = one(at.getStateItemJson(slot, i), l[i]); if (fault) return `at ${i}: ${fault}`; }
    return null;
  },
  ordinals(at, slot, l, r) {
    const a = r.int(l.length);
    const asked = [a, a + 1, a + 2, a + 1, l.length - 1, 0, l.length, -1, a + 3, r.int(l.length), ...Array.from({ length: 200 }, (_, i) => a + 250 - i)];
    const got = at.getStateItemsJson(slot, asked);
    if (got.length !== asked.length) return `${got.length} answers to ${asked.length} places`;
    for (const [i, place] of asked.entries()) { const fault = one(got[i], l[place]); if (fault) return `at ${place}: ${fault}`; }
    return null;
  },
  tail: (at, slot, l, r) => { const count = 1 + r.int(40); return differs(json(at.getStateTail(slot, count)), l.slice(-count)); },
  whole: (at, slot, l) => differs(json(at.getState(slot)), l),
  length: (at, slot, l) => { const got = at.getStateLen(slot); return got === l.length ? null : `${got} instead of ${l.length}`; },
  index(at, slot, l, r) {
    const k = `k${r.int(5)}`;
    let hits = at.queryStateIndexEq(slot, '/k', k, {});
    if (!hits) { at.registerStateFieldIndex(slot, '/k', 'string'); hits = at.queryStateIndexEq(slot, '/k', k, {}); }
    const want = l.flatMap((n, i) => (`k${n % 5}` === k ? [i] : []));
    return String(hits?.toSorted((a, b) => a - b)) === String(want) ? null : `${hits?.length} places hold ${k}, not the ${want.length} that should`;
  },
};
const KINDS = Object.keys(READS);
let readings = 0;
/** Every way to read a list, `first` before the others. A wrong answer comes back before an error does. */
function readAll(at, slot, l, first, r) {
  let threw = null;
  for (const kind of [first, ...KINDS.filter(other => other !== first)]) {
    let fault;
    readings++;
    try { fault = READS[kind](at, slot, l, r); } catch (error) { threw ??= `${kind} threw ${error.code ?? ''} ${error.message}`.slice(0, 200); continue; }
    if (fault) return `WRONG by ${kind}: ${fault}`;
  }
  return threw;
}
const bytesOf = (at, slot) => `${hash(at.getState(slot))} ${hash(at.getStateSlice(slot, 0, 1e9))}`;

const DO = {
  append: (at, slot, op) => at.appendToState(slot, Buffer.from(raw(op.items[0]))),
  many: (at, slot, op) => at.appendManyToStateJson(slot, op.items.map(n => JSON.parse(raw(n)))),
  edit: (at, slot, op) => at.editStateItem(slot, op.at, Buffer.from(raw(op.items[0]))),
  redact: (at, slot, op) => at.redactStateItems(slot, op.at, op.at + op.count),
};
const after = (l, op) => (op.kind === 'edit' ? l.with(op.at, op.items[0]) : op.kind === 'redact' ? l.toSpliced(op.at, op.count) : [...l, ...op.items]);
let fresh = 1_000_000;
const fill = count => Array.from({ length: count }, () => fresh++);
const makeOp = (kind, l, r) => ({ kind, items: kind === 'redact' ? [] : fill(kind === 'many' ? r.pick([3, 20]) : 1), at: r.int(l.length - 5), count: 1 + r.int(4) });

if (process.argv[2] === '--child') {
  const config = JSON.parse(readFileSync(process.argv[3], 'utf8'));
  const acks = openSync(config.acks, 'w');
  const say = line => writeSync(acks, `${JSON.stringify(line)}\n`);
  const r = rng(config.seed, 0);
  const store = load(config.module).open({ path: config.store });
  const at = on => (on === 'main' ? store : store.view(on));
  const lists = config.lists;
  for (const on of config.read) {
    let fault;
    try { fault = READS[config.first](at(on), LIST, lists[on], r); } catch (error) { fault = `threw ${error.message}`; }
    say({ read: on, ...(fault && { fault: `${config.first}: ${fault}` }) });
  }
  for (const [i, op] of config.ops.entries()) {
    say({ begin: i });
    if (i === 0) writeSync(1, 'begin\n');
    const start = performance.now();
    try { DO[op.kind](at(op.on), LIST, op); } catch (error) {
      if (!config.tolerant) throw error;
      say({ threw: i, error: `${error.code ?? ''} ${error.message}`.slice(0, 160) });
      continue;
    }
    say({ ok: i, ms: performance.now() - start });
    if (config.dieAfter === i && !config.live) process.kill(process.pid, 'SIGKILL');
    lists[op.on] = after(lists[op.on], op);
    if (config.live) {
      const fault = readAll(at(op.on), LIST, lists[op.on], r.pick(KINDS), r);
      say({ live: i, on: op.on, ...(fault ? { fault } : { bytes: bytesOf(at(op.on), LIST) }) });
      if (config.dieAfter === i) process.kill(process.pid, 'SIGKILL');
    }
  }
  try { store.close(); } catch (error) { if (!config.tolerant) throw error; say({ closeThrew: error.message.slice(0, 160) }); }
  say({ end: true });
  process.exit(0);
}

const { values: options } = parseArgs({ options: { new: { type: 'string' }, beside: { type: 'string' }, old: { type: 'string', multiple: true, default: [] },
  seeds: { type: 'string', default: '1-4' }, cycles: { type: 'string', default: '14' }, items: { type: 'string', default: '50000' } } });
const NEW = realpathSync(options.new);
const BESIDE = realpathSync(options.beside);
const [firstSeed, lastSeed = firstSeed] = options.seeds.split('-').map(Number);
const base = realpathSync(mkdtempSync(join(tmpdir(), 'first-write-')));
process.on('exit', () => rmSync(base, { recursive: true, force: true }));
const outcomes = {};
const bad = [];
const count = (name, detail) => {
  outcomes[name] = (outcomes[name] ?? 0) + 1;
  if (name.startsWith('note') && outcomes[name] < 3) console.log(`${name} ${JSON.stringify(detail)}`);
  if (name.includes('BAD') && bad.length < 60) { bad.push(name); console.log(`${name} ${JSON.stringify(detail ?? null).slice(0, 700)}`); }
};
const times = { first: [], second: [] };
const withStore = (module, path, use) => { const store = load(module).open({ path }); try { return use(store, on => (on === 'main' ? store : store.view(on))); } finally { store.close(); } };

let runs = 0;
function child(dir, config, { wrap = [], kill = null } = {}) {
  const file = join(dir, `config-${++runs}.json`);
  writeFileSync(file, JSON.stringify(config));
  writeFileSync(config.acks, '');
  const [command, ...args] = [...wrap, process.execPath, fileURLToPath(import.meta.url), '--child', file];
  return new Promise(resolve => {
    const process_ = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    process_.stderr.on('data', part => { stderr += part; });
    let begun = false;
    process_.stdout.on('data', () => { if (!begun && kill !== null) setTimeout(() => process_.kill('SIGKILL'), kill); begun = true; });
    const limit = setTimeout(() => process_.kill('SIGKILL'), 300_000);
    process_.on('close', (status, signal) => {
      clearTimeout(limit);
      rmSync(file, { force: true });
      resolve({ status, signal, stderr: stderr.slice(-400), said: readFileSync(config.acks, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) });
    });
  });
}

/** What both builds find in a store after a run: each write that returned, and one in flight whole or not at all. */
function settle(name, path, lists, ops, said, { first, r, about, newFirst = true }) {
  const begun = ops.filter((_, i) => said.some(line => line.begin === i));
  const returned = ops.filter((_, i) => said.some(line => line.ok === i));
  const open = begun.filter(op => !returned.includes(op));
  const step = (from, op) => ({ ...from, [op.on]: after(from[op.on], op) });
  const without = returned.reduce(step, lists);
  let candidates = open.length ? [without, begun.reduce(step, lists)] : [without];
  let place = -1;
  const bytes = {};
  for (const [who, module] of newFirst ? [['new', NEW], ['beside', BESIDE]] : [['beside', BESIDE], ['new', NEW]]) {
    try {
      withStore(module, path, (store, at) => {
        const faults = [];
        const fits = candidates.findIndex(lists_ => { const fault = Object.keys(lists_).map(on => { const wrong = readAll(at(on), LIST, lists_[on], first, r); return wrong && `${on}: ${wrong}`; }).find(Boolean); if (fault) faults.push(fault); return !fault; });
        if (fits === -1) return count(`${name}: BAD ${who} shows lost or changed items`, { ...about, open: open.map(op => op.kind), faults });
        if (place === -1) place = fits;
        candidates = [candidates[fits]];
        bytes[who] = Object.fromEntries(Object.keys(lists).map(on => [on, bytesOf(at(on), LIST)]));
      });
    } catch (error) { count(`${name}: BAD ${who} does not open it`, { ...about, error: error.message.slice(0, 200) }); }
  }
  for (const on of Object.keys(lists)) {
    if (bytes.new && bytes.beside && bytes.new[on] !== bytes.beside[on]) count('note: the bytes of a list differ between the two builds', about);
    const live = said.findLast(line => line.live !== undefined && line.on === on);
    const later = live && ops.some((op, i) => op.on === on && i > live.live && said.some(line => line.begin === i));
    if (bytes.new && live?.bytes && !later) count(live.bytes === bytes.new[on] ? 'the open store gave the same bytes as after the next open' : `${name}: BAD the open store gave other bytes than after the next open`, about);
  }
  return { lists: candidates[0], open: open.length, landed: place === 1 };
}

/** One store through many processes. Each reads the list, writes to it, and most are killed. */
async function cycles(name, seed, path, start, heads, dir) {
  const r = rng(`${name}/${seed}`, 0);
  let lists = { main: start };
  let writeMs = 20;
  for (let c = 0; c < Number(options.cycles); c++) {
    const head = heads(c, r);
    const fork = r.int(2) ? `f${c}` : null;
    withStore(NEW, path, store => {
      for (const on of Object.keys(lists)) if (on !== 'main') store.deleteBranch(on);
      if (head === 'a full snapshot') store.compactState(LIST);
      if (head === 'a Set') store.setState(LIST, text(lists.main));
      if (fork) store.createBranch(fork, 'main');
    });
    lists = { main: lists.main, ...(fork && { [fork]: lists.main }) };
    const sides = Object.keys(lists);
    const ops = [];
    let then = lists;
    for (let i = 0; i < 4; i++) {
      const on = r.pick(sides);
      const op = { on, ...makeOp(r.pick(['append', 'append', 'append', 'many', 'edit', 'redact']), then[on], r) };
      ops.push(op);
      then = { ...then, [on]: after(then[on], op) };
    }
    const mode = c === 0 ? 'not killed' : r.pick(['killed inside the first write', 'killed inside the first write', 'killed inside the first write', 'killed when it returned', 'killed after reading again', 'killed later']);
    const first = c === 0 ? 'slice' : r.pick(['slice', 'slice', 'slice', ...KINDS]);
    const config = { module: NEW, store: path, acks: join(dir, 'acks'), seed: `${seed}/${c}`, lists, read: r.int(2) ? sides : sides.toReversed(), first, ops,
      live: ['not killed', 'killed after reading again'].includes(mode), dieAfter: mode === 'killed when it returned' ? 0 : mode === 'killed after reading again' ? r.int(2) : undefined };
    const kill = mode === 'killed inside the first write' ? r.next() * writeMs * 1.1 : mode === 'killed later' ? writeMs + r.next() * 20 : null;
    const { status, signal, stderr, said } = await child(dir, config, { kill });
    const about = { seed, c, head, mode, first, fork: Boolean(fork) };
    if (status) count(`${name}: BAD a call threw`, { ...about, stderr });
    for (const line of said.filter(line => line.fault)) count(`${name}: BAD the open store shows something else`, { ...about, line });
    const ms = i => said.find(line => line.ok === i)?.ms;
    if (mode === 'not killed' && ms(0)) writeMs = ms(0);
    if (head !== 'as it was left' && ms(0) !== undefined && first !== 'whole' && first !== 'length') times.first.push(ms(0));
    if (ms(1) !== undefined && ops[1].on === ops[0].on) times.second.push(ms(1));
    const result = settle(name, path, lists, ops, said, { first: r.pick(KINDS), r, about, newFirst: c % 2 === 0 });
    const late = mode !== 'not killed' && signal !== 'SIGKILL' ? ', but the kill came too late' : '';
    count(`${name}, newest record ${head}: ${mode}${late}, ${result.open ? `the write in flight is ${result.landed ? 'there' : 'absent'}` : 'nothing in flight'}`);
    lists = result.lists;
  }
  // The comparison must notice one lost item and two that changed places.
  withStore(NEW, path, store => {
    const l = lists.main;
    const caught = [l.toSpliced(l.length >> 1, 1), l.with(4, l[5]).with(5, l[4])].every(wrong => readAll(store, LIST, wrong, 'whole', r)?.startsWith('WRONG'));
    count(caught ? 'control, a lost item and two swapped ones: caught' : 'BAD control, a lost or swapped item was not noticed');
  });
}

function makeStore(module, path, l, singles = []) {
  const store = load(module).create({ path });
  store.registerState({ id: LIST, strategy: 'append_log', deltaSnapshotEvery: 1_000_000, fullSnapshotEvery: 1000 });
  store.setAutoSnapshot(false);
  store.setState(LIST, text(l));
  for (const n of singles) store.appendToState(LIST, Buffer.from(raw(n)));
  store.sync();
  store.close();
  return [...l, ...singles];
}

/** A read of the log fails inside the first write: the write must stand, and no read may give wrong items. */
async function failing(seed, dir) {
  const r = rng(`failing/${seed}`, 0);
  for (const head of ['a full snapshot', 'a Set']) for (const lasts of ['once', 'from then on']) {
    const name = `a read fails ${lasts} inside the first write, newest record ${head}`;
    const made = join(dir, 'made');
    const path = join(dir, 'failing');
    const list = makeStore(NEW, made, fill(8000));
    if (head === 'a full snapshot') withStore(NEW, made, store => store.compactState(LIST));
    const again = () => { rmSync(path, { recursive: true, force: true }); cpSync(made, path, { recursive: true }); };
    const lists = { main: list };
    const ops = [makeOp(r.pick(['append', 'many', 'edit', 'redact']), list, r), makeOp('append', list, r)].map(op => ({ on: 'main', ...op }));
    const config = { module: NEW, store: path, acks: join(dir, 'acks'), seed: `failing/${seed}`, lists, read: ['main'], first: 'slice', ops, live: true, tolerant: true };
    const record = join(dir, 'record');
    const trace = ['strace', '-f', '-y', '-o', record, '-P', join(path, 'records.log'), '-P', config.acks, '-e', 'trace=read,write'];
    again();
    await child(dir, config, { wrap: trace });
    const calls = readFileSync(record, 'utf8').split('\n');
    const begin = calls.findIndex(line => line.includes('{\\"begin\\":0}'));
    const end = calls.findIndex(line => line.includes('{\\"ok\\":0'));
    const main = calls[begin]?.split(' ', 1)[0];
    const reads = part => part.filter(line => line.split(' ', 1)[0] === main && /\bread\(\d+<[^>]*records\.log>/.test(line)).length;
    const [before, inside] = [reads(calls.slice(0, begin)), reads(calls.slice(begin, end))];
    if (begin === -1 || end === -1 || !inside) { count(`${name}: BAD the first write read nothing from the log, so nothing was tested`, { begin, end, before, inside }); continue; }
    again();
    const hit = before + 1 + r.int(inside);
    const { status, stderr, said } = await child(dir, config, { wrap: [...trace, '-e', `inject=read:error=EIO:when=${hit}${lasts === 'once' ? '' : '+'}`] });
    const about = { seed, op: ops[0].kind, hit, before, inside };
    if (!readFileSync(record, 'utf8').includes('INJECTED')) { count(`${name}: BAD no read failed, so nothing was tested`, about); continue; }
    if (status) count(`${name}: BAD the process ended`, { ...about, stderr });
    const threw = said.filter(line => line.threw !== undefined);
    const wrong = said.filter(line => line.fault?.startsWith('WRONG') || (line.fault && lasts === 'once'));
    if (wrong.length) count(`${name}: BAD the open store after it`, { ...about, wrong });
    const errors = said.filter(line => line.live !== undefined && line.fault).length;
    const result = settle(name, path, lists, ops, said, { first: r.pick(KINDS), r, about });
    count(`${name}: ${threw.length ? `a write threw (${threw.map(line => ops[line.threw].kind)}) and is ${result.landed ? 'there' : 'absent'}` : 'both writes returned and are there'}, ${errors} of ${said.filter(line => line.live !== undefined).length} later reads gave an error`, about);
    for (const one_ of [made, path]) rmSync(one_, { recursive: true, force: true });
  }
}

/** Lists as a release before 0.3.0 leaves them, each ending in another kind of JSON record. */
function makeOld(module, path) {
  const store = load(module).create({ path });
  const lists = {};
  const begin = (slot, snapshots) => { store.setAutoSnapshot(snapshots); store.registerState({ id: slot, strategy: 'append_log', deltaSnapshotEvery: 7, fullSnapshotEvery: 3 }); lists[slot] = []; };
  const put = (slot, op) => { DO[op.kind](store, slot, op); lists[slot] = after(lists[slot], op); };
  const add = (slot, count_) => { for (const n of fill(count_)) put(slot, { kind: 'append', items: [n] }); };
  const change = slot => { put(slot, { kind: 'edit', at: 3, items: fill(1) }); put(slot, { kind: 'redact', at: 5, count: 2, items: [] }); add(slot, 2); };
  const set = slot => { lists[slot] = fill(400); store.setState(slot, text(lists[slot])); };
  begin('appended', false); add('appended', 320); change('appended');
  begin('auto-snapshots', true); add('auto-snapshots', 330); change('auto-snapshots'); add('auto-snapshots', 9);
  begin('set', false); set('set');
  begin('set-changed', false); set('set-changed'); change('set-changed');
  begin('compacted', false); add('compacted', 310); store.compactState('compacted');
  begin('compacted-changed', false); add('compacted-changed', 310); store.compactState('compacted-changed'); change('compacted-changed');
  store.sync();
  store.close();
  return lists;
}

/** Such a store read, written, compacted, written again and read, in five sessions of `module` and one of `other`. */
function walk(module, other, first, kind, made, start, path) {
  rmSync(path, { recursive: true, force: true });
  cpSync(made, path, { recursive: true });
  const r = rng(`walk/${first}/${kind}`, 0);
  const faults = {};
  const lists = { ...start };
  let last = {};
  let checks = 0;
  const session = (step, work, by = module) => {
    const seen = {};
    const note = (slot, when, fault) => { checks++; if (fault) faults[`${step}, ${when}, ${slot}, first by ${first}, then ${kind}`] = fault; };
    try {
      withStore(by, path, store => {
        for (const slot of Object.keys(lists)) {
          note(slot, 'opened', readAll(store, slot, lists[slot], first, r));
          if (last[slot] && by === module) note(slot, 'bytes', last[slot] === bytesOf(store, slot) ? null : 'WRONG: other bytes than before the close');
          if (!work) continue;
          work(store, slot);
          note(slot, 'after the call', readAll(store, slot, lists[slot], first, r));
          seen[slot] = bytesOf(store, slot);
        }
      });
    } catch (error) { note('all', 'session', `threw ${error.message}`.slice(0, 200)); }
    last = seen;
  };
  const write = (store, slot) => { const op = makeOp(kind, lists[slot], r); DO[kind](store, slot, op); lists[slot] = after(lists[slot], op); };
  session('1 as the old release left it', write);
  session('2 written to', (store, slot) => store.compactState(slot));
  session('3 compacted', write);
  session('4 written to again', null);
  session('5 read by the other build', null, other);
  return { faults, checks };
}

for (let seed = firstSeed; seed <= lastSeed; seed++) {
  const dir = join(base, `${seed}`);
  mkdirSync(dir);
  const usual = (c, r) => (c === 0 ? 'a full snapshot' : r.pick(['a full snapshot', 'a full snapshot', 'a Set', 'as it was left']));
  const path = join(dir, 'store');
  await cycles('list of the new build', seed, path, makeStore(NEW, path, fill(Number(options.items))), usual, dir);
  rmSync(path, { recursive: true, force: true });
  await failing(seed, dir);
  for (const old of options.old.map(one_ => realpathSync(one_))) {
    const { version } = JSON.parse(readFileSync(join(old, 'package.json'), 'utf8'));
    const start = makeStore(old, path, fill(1500), fill(1500));
    if (!readFileSync(join(path, 'records.log')).includes('"prev_update_offset":')) count(`BAD ${version} left no JSON record, so nothing old was tested`);
    await cycles(`list of ${version}`, seed, path, start, (c, r) => (c < Number(options.cycles) / 2 ? 'as it was left' : usual(c, r)), dir);
    rmSync(path, { recursive: true, force: true });
  }
  rmSync(dir, { recursive: true, force: true });
  console.log(`seed ${seed} done, ${new Date().toISOString().slice(11, 19)}, ${readings} readings of a list so far`);
}
for (const old of options.old.map(one_ => realpathSync(one_))) {
  const { version } = JSON.parse(readFileSync(join(old, 'package.json'), 'utf8'));
  const made = join(base, 'old');
  const lists = makeOld(old, made);
  if (!readFileSync(join(made, 'records.log')).includes('"prev_update_offset":')) count(`BAD ${version} left no JSON record, so nothing old was tested`);
  for (const first of KINDS) for (const kind of Object.keys(DO)) {
    // The numbers of new items go on, so both builds get the same calls but not the same items.
    const known = walk(BESIDE, NEW, first, kind, made, lists, join(base, 'walk')).faults;
    const { faults, checks } = walk(NEW, BESIDE, first, kind, made, lists, join(base, 'walk'));
    outcomes[`lists of ${version}, checks made`] = (outcomes[`lists of ${version}, checks made`] ?? 0) + checks;
    for (const [where, fault] of Object.entries(faults)) count(where in known ? `lists of ${version}: wrong in both builds` : `lists of ${version}: BAD in the new build only`, { where, fault, beside: known[where] });
    for (const where of Object.keys(known)) if (!(where in faults)) { count(`lists of ${version}: wrong in the other build only`); if (outcomes[`lists of ${version}: wrong in the other build only`] < 6) console.log(`other build only: ${where}: ${known[where]}`); }
  }
  rmSync(made, { recursive: true, force: true });
}

const middle = list => list.toSorted((a, b) => a - b)[list.length >> 1]?.toFixed(2);
console.log(`the first write after a read took ${middle(times.first)} ms (middle of ${times.first.length}), a second one ${middle(times.second)} ms (middle of ${times.second.length}); ${readings} readings of a list here`);
const inside = Object.entries(outcomes).filter(([name]) => name.startsWith('list of the new build') && name.includes('killed inside') && name.includes('in flight is')).reduce((sum, [, n]) => sum + n, 0);
if (!inside) count('BAD no kill hit the first write, so the main case was not tested');
for (const name of Object.keys(outcomes).sort()) console.log(`${String(outcomes[name]).padStart(6)}  ${name}`);
process.exit(Object.keys(outcomes).some(name => name.includes('BAD')) ? 1 : 0);
