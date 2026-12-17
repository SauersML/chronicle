// Power cuts of a store that several processes had open, one after the other. What the first one left without a sync, the second one
// promises: its sync() says that everything is on the disk, also what it only found there.
//   node relay.mjs --build <package> --dir <folder> [--old <package>] [--waits yes|no [--older <name>=<package> ...]]
// With --waits, state.bin is so large that a sync leaves it, and the power goes in the syncs after that. `yes`: branches.bin has to name the
// newest state change, so a lost one is never silent. `no`: a build without the name, in which it has to be.
// With --old, the first process is that release, and the last one writes the store's first record whose checksum covers the header too.
// Each process is recorded, and the disk is followed over all of them. Then the power goes after any call of the last one.
// In between, one process may tear the end of the log, as a kill in the middle of a write does, and a sync may fail once.
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { CALLS, follow, parse, writeImage } from './images.mjs';
import { bytes, change, held, kind, SEALED, walk } from './truth.mjs';

const JOURNAL = 'made-up/journal', TORN = 'TORN-HALF', MORE = [1000001, 1000002, 1000003], JOBS = ['job/7/result', 'job/7/notes'], ASIDE = 'made-up-aside', me = fileURLToPath(import.meta.url);
const load = where => createRequire(join(realpathSync(where), 'package.json'))(realpathSync(where)).JsStore;

if (process.argv[2] === '--act') {
  // Every line in `acks` is written after the call returned, so whoever reads it may rely on that call.
  const [, , , where, path, acks, plan] = process.argv, log = openSync(acks, 'a'), say = line => writeSync(log, `${line}\n`);
  let store, value = 0, n = Number(readFileSync(acks, 'utf8').split('\n').filter(line => line.startsWith('b ')).length), named = readFileSync(acks, 'utf8').split('\n').length;
  for (const [what, many = 1] of JSON.parse(plan)) for (let i = 0; i < many; i++) {
    if (what === 'open') { store = load(where).openOrCreate({ path }); say('o'); }
    if (what === 'first') { store.registerState({ id: 'messages', strategy: 'append_log', deltaSnapshotEvery: 50, fullSnapshotEvery: 100 }); say('r messages'); }
    if (what === 'put') {
      say(`b ${n}`);
      if (n % 2) store.appendJson(JOURNAL, { n, text: 'made up '.repeat(n * 7 % 60) }); else store.appendToStateJson('messages', { n, text: 'made up '.repeat(n * 11 % 90) });
      say(`a ${n++}`);
    }
    if (what === 'crowd') {
      // An index of more than 1 MiB. From there on a build may put off saving state.bin.
      store.registerState({ id: 'crowd', strategy: 'append_log', deltaSnapshotEvery: 50, fullSnapshotEvery: 100 }); say('r crowd');
      store.setStateJson('crowd', Array.from({ length: 9000 }, (_, k) => ({ key: `${k}-`.padEnd(150, 'made-up-') })));
      store.registerStateFieldIndex('crowd', '/key', 'string');
    }
    if (what === 'patched') { store.registerState({ id: 'patched', strategy: 'patch' }); say('r patched'); }
    if (what === 'jobs') for (const id of JOBS) { store.registerState({ id, strategy: 'snapshot' }); store.setStateJson(id, { v: 1, text: 'made up '.repeat(9) }); say(`v ${id} 1`); }
    if (what === 'set') { store.setStateJson('patched', { text: 'made up '.repeat(30), v: ++value }); say(`v patched ${value}`); }
    if (what === 'end') { store.endStates('job/7'); say('q'); }
    if (what === 'sync') for (let left = 4; left; left--) try { store.sync(); say('s'); break; } catch (error) { say(`x ${error.message.slice(0, 80).replaceAll('\n', ' ')}`); }
    if (what === 'aside') {
      // Messages on a branch of their own, each promised by a sync of its own.
      if (!store.listBranches().some(one => one.name === ASIDE)) { store.createBranch(ASIDE); say(`k ${ASIDE}`); }
      if (store.currentBranch().name !== ASIDE) store.switchBranch(ASIDE);
      store.appendToStateJson('messages', { g: i }); say(`g ${i}`);
      store.sync(); say('s');
      if (i === many - 1) store.switchBranch('main');
    }
    if (what === 'delete') { say(`D ${ASIDE}`); store.deleteBranch(ASIDE); say(`d ${ASIDE}`); }
    if (what === 'save') {
      // A save with nothing new in the log.
      const name = `made-up-${named++}`;
      try {
        if (i % 3 === 0) { store.registerState({ id: name, strategy: 'snapshot' }); say(`r ${name}`); }
        else if (i % 3 === 1) { store.createBranch(name); say(`k ${name}`); }
        else { const to = store.currentBranch().name === 'main' ? store.listBranches().find(one => one.name !== 'main').name : 'main'; store.switchBranch(to); say(`w ${to}`); }
      } catch (error) { say(`x ${error.message.slice(0, 80).replaceAll('\n', ' ')}`); }
    }
    if (what === 'tear') {
      // The front of a record whose content never arrived in full.
      const head = Buffer.alloc(40), type = Buffer.from(JOURNAL), length = Buffer.alloc(5);
      head.write('REC\0', 'latin1'); head[4] = 1; head.writeBigUInt64LE(1n << 30n, 6); head.writeBigUInt64LE(1n << 30n, 14); head.writeUInt16LE(type.length, 38); length.writeUInt32LE(5000, 1);
      // It is on the disk already, as when the system wrote it out by itself. Otherwise it could never come back.
      const end = openSync(join(path, 'records.log'), 'a');
      writeSync(end, Buffer.concat([head, type, length, Buffer.from(TORN.repeat(20))])); fsyncSync(end); closeSync(end);
      say('t');
    }
    if (what === 'kill') process.kill(process.pid, 'SIGKILL');
    if (what === 'close') { store.close(); say('e'); }
  }
  process.exit(0);
}
if (process.argv[2] === '--look') {
  const JsStore = load(process.argv[3]);
  const all = readFileSync(process.argv[4], 'utf8').split('\n').filter(Boolean).map(path => {
    let store;
    try { store = JsStore.open({ path }); } catch (error) { return { refuses: error.message.replaceAll(path, 'PATH').slice(0, 250) }; }
    try {
      const seen = { branches: store.listBranches().map(one => one.name), states: store.listStates().map(one => one.id), current: store.currentBranch().name };
      seen.dropped = store.recovery?.()?.droppedBytes ?? 0;
      if (seen.current !== 'main') store.switchBranch('main');
      seen.values = Object.fromEntries([...JOBS, 'patched'].map(id => { try { return [id, store.getStateJson(id)?.v ?? null]; } catch (error) { return [id, error.message.slice(0, 120)]; } }));
      seen.ns = [...(seen.states.includes('messages') ? store.getStateJson('messages') ?? [] : []), ...store.getRecordIdsByType(JOURNAL).map(id => store.getRecord(id).payload).filter(payload => payload.length).map(payload => JSON.parse(payload))].map(one => one.n).sort((a, b) => a - b);
      if (seen.branches.includes(ASIDE)) { store.switchBranch(ASIDE); seen.aside = (store.getStateJson('messages') ?? []).filter(one => 'g' in one).map(one => one.g); store.switchBranch('main'); }
      seen.size = statSync(join(path, 'records.log')).size;
      if (process.argv[6] === 'on') for (const n of MORE) store.appendJson(JOURNAL, { n });
      store.close();
      if (process.argv[6] === 'on') {
        const again = JsStore.open({ path });
        if (again.currentBranch().name !== 'main') again.switchBranch('main');
        seen.more = again.getRecordIdsByType(JOURNAL).slice(-MORE.length).map(id => JSON.parse(again.getRecord(id).payload).n);
        seen.later = again.recovery?.()?.droppedBytes ?? 0;
        again.close();
      }
      return seen;
    } catch (error) { return { fails: error.message.slice(0, 250) }; }
  });
  writeFileSync(process.argv[5], JSON.stringify(all));
  process.exit(0);
}

const { values: o } = parseArgs({ options: { build: { type: 'string' }, old: { type: 'string' }, waits: { type: 'string' }, older: { type: 'string', multiple: true, default: [] }, dir: { type: 'string' }, name: { type: 'string', default: 'this build' } } });
mkdirSync(o.dir, { recursive: true });
const DIR = join(realpathSync(o.dir), `relay-${process.pid}`), say = text => console.log(`${new Date().toISOString().slice(11, 19)} ${text}`);
mkdirSync(DIR);
const gone = path => { if (!path.startsWith(`${DIR}/`)) throw new Error(`not mine: ${path}`); rmSync(path, { recursive: true, force: true }); };
let rooms = 0, red = 0;
const onLog = call => ['fsync', 'fdatasync'].includes(call.name) && /records\.log$/.test(nameIn(call));
const nameIn = call => { const [, name = ''] = /^\d+<([^>]*)>/.exec(call.args) ?? []; return name.startsWith('\\x') ? Buffer.from(name.replaceAll('\\x', ''), 'hex').toString() : name; };
const textIn = call => { const [, text = ''] = /"([^"]*)"/.exec(call.args) ?? []; return Buffer.from(text.replaceAll('\\x', ''), 'hex').toString(); };

/** Runs the processes one after the other and gives back what each of them called. `fail` makes one sync of the last one fail. */
function record(processes, fail) {
  const room = join(DIR, `room-${rooms++}`), store = join(room, 'store'), acks = join(room, 'acks');
  mkdirSync(room); writeFileSync(acks, '');
  const parts = processes.map((plan, k) => {
    const out = join(room, `calls-${k}`), last = k === processes.length - 1;
    const child = spawnSync('strace', ['-f', '-y', '-xx', '-s', '8388608', '-o', out, '-e', `trace=${CALLS}`, ...(fail && last ? ['-e', `inject=${fail[0]}:error=EIO:when=${fail[1]}`] : []),
      process.execPath, me, '--act', plan.build ?? o.build, store, acks, JSON.stringify(plan)], { encoding: 'utf8' });
    if (child.status !== 0 && child.signal !== 'SIGKILL' && child.status !== 137) throw new Error(`process ${k} ended with ${child.signal ?? child.status}: ${child.stderr.slice(-600)}`);
    return parse(readFileSync(out, 'latin1'));
  });
  return { room, store, acks, parts, lines: readFileSync(acks, 'utf8').split('\n').filter(Boolean) };
}

const looked = (build, room, paths, on = '') => {
  const list = join(room, 'list'), out = join(room, 'out');
  writeFileSync(list, paths.join('\n')); writeFileSync(out, '');
  const child = spawnSync(process.execPath, [me, '--look', build, list, out, on], { encoding: 'utf8', maxBuffer: 1 << 28 });
  if (child.status !== 0) throw new Error(`the looking process ended with ${child.signal ?? child.status}: ${child.stderr.slice(-600)}`);
  return JSON.parse(readFileSync(out, 'utf8'));
};
/** Three more entries were written after the open, and the store was opened once more. They are there, the log is whole, and what the MANIFEST names is kept to. */
function wentOn(path, one) {
  const log = bytes(path, 'records.log'), all = walk(log), wrong = [];
  if (JSON.stringify(one.more) !== JSON.stringify(MORE) || one.later) wrong.push(`written on, and then the newest entries read ${one.more}, with ${one.later} bytes cut off`);
  if ((all.at(-1)?.end ?? 0) !== log.length) wrong.push(`written on, and the log is whole only up to byte ${all.at(-1)?.end} of ${log.length}`);
  if (kind(path).named && !all.at(-1)?.sealed) wrong.push('written on, and the MANIFEST names the newer kind, but the last record is of the older one');
  return wrong;
}

/** The power goes after each call of the last process. `less` takes calls out, for a control. `newer` checks the first record of the newer kind too. */
function cut({ room, store, acks, parts }, modes, less = () => true, newer = false, waits = false) {
  const before = parts.slice(0, -1).flat(), last = parts.at(-1).filter(less), images = [], lines = [];
  let torn = false, i = 0;
  // Only calls that touch the store count, so the earlier processes are followed once alone.
  let from = 0, seen = 0, between = false;
  follow(before, { root: store, acks, line: () => {}, at: () => from++ });
  follow([...before, ...last], { root: store, acks, line: line => { lines.push(line); if (line === 't') torn = true; }, at: (disk, _, name, on) => {
    if (['fsync', 'fdatasync'].includes(name) && /records\.log$/.test(on)) between = true;
    if (name.startsWith('rename') && /branches\.bin$/.test(on)) between = false;
    if (seen++ < from) return;
    for (const mode of modes) {
      const to = join(room, `image-${i++}`);
      writeImage(disk, store, to, mode, { next: Math.random, int: most => Math.floor(Math.random() * most) });
      images.push({ to, mode, lines: lines.slice(), torn, call: seen, between });
    }
  } });
  if (!images.length) throw new Error('premise: the last process changed nothing on the disk');
  const logs = images.map(({ to }) => bytes(to, 'records.log')), kinds = newer ? images.map(({ to }) => kind(to)) : [], changes = waits ? images.map(({ to }) => change(to)) : [], says = images.map(({ to }) => held(to));
  // The old release comes first, and only to stores that it has to refuse and leave alone.
  const barred = images.filter((_, k) => kinds[k]?.named), refused = barred.length ? looked(o.old, room, barred.map(one => one.to)) : [];
  const tally = {}, bad = [], count = what => { tally[what] = (tally[what] ?? 0) + 1; };
  barred.forEach(({ to, mode, call }, k) => {
    const same = bytes(to, 'records.log').equals(logs[images.findIndex(one => one.to === to)]);
    if (refused[k].refuses && same) count('the old release refuses it and leaves it alone'); else { count('BAD'); bad.push(`after call ${call}, unsynced part ${mode}: the old release ${refused[k].refuses ? 'changed the log' : 'opened it'}`); }
  });
  looked(o.build, room, images.map(one => one.to), newer ? 'on' : '').forEach((one, k) => {
    const { to, mode, lines: heard, torn: was, call } = images[k];
    count('images');
    const done = [], states = [], branches = ['main'];
    let promised = 0, synced = -1;
    heard.forEach((line, at) => { const [mark, name] = line.split(' '); if (mark === 'a') done.push(Number(name)); if (mark === 's') { promised = done.length; synced = at; } if (mark === 'r') states.push(name); if (mark === 'k') branches.push(name); if (mark === 'D') branches.splice(branches.indexOf(name), 1); });
    // Only a sync of the last process, after the tearing, promises that the torn end is gone for good.
    const cleaned = was && synced > heard.indexOf('t');
    const wrong = [], is = kinds[k], named = changes[k];
    if (named) count('branches.bin names a state change');
    if (says[k]) count(!says[k].whole ? 'what branches.bin says of the log is torn' : 'branches.bin says what the log holds');
    if (says[k]?.more) wrong.push(`branches.bin says that the log holds ${says[k].records} records up to number ${says[k].newest}, and it doesn't`);
    if (named && !named.there && mode !== 'hole') wrong.push(`branches.bin names state change ${named.sequence} on branch ${named.branch}, and the log lacks it`);
    if (waits && images[k].between) count("between the log's sync and the next branches.bin");
    if (is?.some && !is.named) wrong.push('a record of the newer kind, without the MANIFEST naming it');
    if (is?.named) count(is.whole ? 'the first newer record is there' : is.torn ? 'only the front of the first newer record is there' : 'the MANIFEST names it, no newer record yet');
    if (one.refuses) { if (mode === 'hole' && !wrong.length) { count(`a hole: it refuses to open${/with valid records after it/.test(one.refuses) ? '' : `, for ANOTHER reason: ${one.refuses.replace(/\/\S+/g, 'PATH').replace(/\d+/g, 'N').slice(0, 160)}`}`); return; } wrong.push(`it refuses to open: ${one.refuses}`); }
    else if (one.fails) wrong.push(`it opens and can't be read: ${one.fails}`);
    else {
      const missing = done.slice(0, promised).filter(n => !one.ns.includes(n));
      if (missing.length) wrong.push(`promised and missing: ${missing.length}, the first ${missing[0]}, state changes among them: ${missing.filter(n => n % 2 === 0).length}`);
      if (one.ns.some((n, at) => n !== at)) wrong.push(`a gap or a double: ${one.ns.join(' ').slice(0, 120)}`);
      const lost = [...states.filter(name => !one.states.includes(name)), ...branches.filter(name => !one.branches.includes(name))];
      const values = new Map(heard.slice(0, synced + 1).filter(line => line.startsWith('v ')).map(line => line.split(' ').slice(1)));
      for (const [id, v] of values) if (!(one.values[id] >= Number(v))) wrong.push(`promised: ${id} has the value ${v}. It reads as ${one.values[id]}`);
      if (is?.torn && mode !== 'hole' && one.dropped !== is.torn) wrong.push(`${is.torn} bytes of a torn newer record, and the open reports ${one.dropped}`);
      if (newer) wrong.push(...wentOn(to, one));
      const aside = heard.slice(0, synced + 1).filter(line => line.startsWith('g ')).map(line => Number(line.slice(2)));
      if (one.aside && aside.some((g, at) => one.aside[at] !== g)) wrong.push(`the branch is there, and of its messages ${aside.join(' ')} it has ${one.aside.join(' ') || 'none'}`);
      if (heard.includes(`d ${ASIDE}`)) { count('after the deletion'); if (one.aside) wrong.push('the deleted branch is back'); }
      else if (heard.includes(`D ${ASIDE}`)) count(`while it is deleted: the branch is ${one.aside ? 'whole' : 'gone'}`);
      if (lost.length) wrong.push(`registered or created, and missing: ${lost.slice(0, 4).join(' ')}`);
    }
    if (cleaned && logs[k].includes(TORN)) wrong.push('the torn end is back after a sync');
    if (cleaned) count('after a sync that promises the cut');
    if (promised) count('with a promise');
    if (wrong.length) { count('BAD'); bad.push(`after call ${call}, unsynced part ${mode}: ${wrong.join('; ')}`); } else count('right');
  });
  for (const { to } of images) gone(to);
  return { tally, bad };
}
/** The first newer record stops at each of its bytes, alone or with zeros behind it. All before it was there already, and stays. */
function torn({ room, store, acks, parts }) {
  const log = join(store, 'records.log'), tally = {}, bad = [], cases = [], lines = [];
  let live = null, heard = [], data = null;
  follow(parts.flat(), { root: store, acks, line: line => lines.push(line), at: disk => { data = disk.live.get(log)?.data ?? data; if (!live && disk.live.get(log)?.data.includes(SEALED)) { live = new Map([...disk.live].map(([path, file]) => [path, file === 'dir' ? file : file.data])); heard = lines.slice(); } } });
  if (!live) throw new Error('premise: a record of the newer kind was written');
  const first = walk(data).find(record => record.sealed);
  if (!first) throw new Error('premise: the first newer record is whole at some moment');
  for (let n = 1; n < first.end - first.at; n++) for (const zeros of [false, true]) {
    const to = join(room, `torn-${n}-${zeros}`), left = data.subarray(0, first.at + n);
    for (const [path, file] of live) {
      const target = path === store ? to : join(to, path.slice(store.length + 1));
      if (file === 'dir') { mkdirSync(target, { recursive: true }); continue; }
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, path !== log ? file : zeros ? Buffer.concat([left, Buffer.alloc(first.end - first.at - n)]) : left);
    }
    cases.push({ to, n, zeros, behind: zeros ? first.end - first.at : n });
  }
  const done = heard.filter(line => line.startsWith('a ')).map(line => Number(line.slice(2))), count = what => { tally[what] = (tally[what] ?? 0) + 1; };
  looked(o.build, room, cases.map(one => one.to), 'on').forEach((one, k) => {
    const { to, n, zeros, behind } = cases[k], wrong = [];
    count('images'); count('with a promise');
    if (one.refuses || one.fails) wrong.push(one.refuses ?? one.fails);
    else {
      if (done.some(m => !one.ns.includes(m))) wrong.push('something older is gone');
      if (one.dropped !== behind) wrong.push(`${behind} bytes had to go, and the open reports ${one.dropped}`);
      if (one.size !== first.at) wrong.push(`the log ends at ${one.size} and not at ${first.at}`);
      wrong.push(...wentOn(to, one));
    }
    count(wrong.length ? 'BAD' : 'right');
    if (wrong.length) bad.push(`${n} of ${first.end - first.at} bytes${zeros ? ', then zeros' : ''}: ${wrong.join('; ')}`);
    gone(to);
  });
  return { tally, bad };
}
const report = (name, { tally, bad }) => { if (!tally['with a promise']) { say(`NO RESULT, ${name}: no image with a promise`); red++; } say(`${o.name}, ${name}: ${Object.entries(tally).map(([what, n]) => `${what} ${n}`).join(', ')}`); for (const one of bad.slice(0, 6)) say(`BAD ${name}: ${one}`); if (bad.length) red++; };
const control = (name, { tally, bad }, sign) => { const caught = bad.filter(one => sign.test(one)).length; say(`${caught ? 'CONTROL as it should be' : 'CONTROL FAILED'}, ${name}: ${tally.images} images, ${caught} show it${caught ? `, for example ${bad.find(one => sign.test(one)).slice(0, 160)}` : ''}`); if (!caught) red++; };
/** The syncs of the log in the last process: while it opened, and later. */
const syncs = ({ parts, acks }) => { const calls = parts.at(-1), opened = calls.findIndex(call => call.name === 'write' && nameIn(call) === acks && textIn(call).startsWith('o')); return { calls, opened, opening: calls.slice(0, opened).filter(onLog), later: calls.slice(opened).filter(onLog) }; };
// A log shorter than state.bin says makes the store refuse. Then the broken promise shows as well.
const BROKEN = /promised and missing|it refuses to open/;
const ALL = ['lost', 'cut', 'zeros', 'hole'], A = [['open'], ['first'], ['put', 12], ['sync'], ['put', 15], ['kill']];

// 1. A writes and is killed. B only opens and syncs. Everything of A's is promised then.
const one = record([A, [['open'], ['sync'], ['put', 4], ['kill']]]), first = syncs(one);
say(`${o.name}: the second process synced the log ${first.opening.length} times while it opened and ${first.later.length} times in its sync()`);
report('found and promised', cut(one, ALL));
control('no sync of the log in the second process', cut(one, ['lost', 'cut'], call => !onLog(call)), BROKEN);
if (!first.later.length) control('no sync of the log while it opens', cut(one, ['lost', 'cut'], call => !first.opening.includes(call)), BROKEN);
else say(`${o.name}: its sync() syncs the log itself, so nothing rests on the open alone`);

// 2. The same with a torn end, which B's open cuts off.
const two = record([A, [['tear']], [['open'], ['sync'], ['put', 4], ['sync'], ['kill']]]), second = syncs(two);
report('a torn end cut off', cut(two, ALL));
const cutAt = second.calls.findIndex(call => call.name === 'ftruncate' && /records\.log$/.test(nameIn(call)));
if (cutAt < 0) throw new Error('premise: the open cuts the torn end off');
control('no sync of the log after the cut', cut(two, ['lost'], call => !(onLog(call) && second.calls.indexOf(call) > cutAt)), /the torn end is back/);

// 3. One sync of the last process fails, at each place once. It is asked again until it says yes.
const plan = [['open'], ['put', 5], ['sync'], ['put', 5], ['sync'], ['kill']], whole = record([A, plan]);
const failed = { tally: {}, bad: [] };
let told = 0, places = 0;
const silent = {};
for (const name of ['fsync', 'fdatasync']) {
  const calls = whole.parts.at(-1), opened = syncs(whole).opened, before = calls.slice(0, opened).filter(call => call.name === name).length, all = calls.filter(call => call.name === name).length;
  for (let n = before + 1; n <= all; n++) {
    const run = record([A, plan], [name, n]), got = cut(run, ['lost', 'cut']);
    places++;
    if (run.lines.some(line => line.startsWith('x '))) told++; else { const where = nameIn(calls.filter(call => call.name === name)[n - 1]).slice(whole.store.length) || 'the folder'; silent[where] = (silent[where] ?? 0) + 1; }
    for (const [what, many] of Object.entries(got.tally)) failed.tally[what] = (failed.tally[what] ?? 0) + many;
    failed.bad.push(...got.bad.map(text => `${name} ${n} fails, ${text}`));
    gone(run.room);
  }
}
if (!places) throw new Error('premise: there are syncs that can fail');
say(`${o.name}: ${places} places where a sync can fail, ${told} times the caller was told${places > told ? `, not for ${JSON.stringify(silent)}` : ''}`);
report('a sync that failed once', failed);

// 4. Many saves with nothing new in the log, by a process that wrote and by one that only found the store.
report('saves with nothing new', cut(record([A, [['open'], ['put', 6], ['sync'], ['save', 24], ['kill']]]), ALL));
report('saves in a store it only found', cut(record([A, [['open'], ['save', 12], ['sync'], ['kill']]]), ALL));
// 6. state.bin waits, and only the log and branches.bin are saved.
if (o.waits) {
  const run = record([[['open'], ['first'], ['crowd'], ['put', 13], ['sync'], ['close']], [['open'], ['put', 3], ['sync'], ['put', 1], ['sync'], ['put', 2], ['sync'], ['put', 4], ['kill']]]);
  const later = syncs(run), saves = later.calls.slice(later.opened).filter(call => call.name.startsWith('rename') && call.args.includes(Buffer.from('/state.bin').toString('hex').replace(/../g, '\\x$&'))).length;
  say(`${o.name}: in the last process ${later.later.length} syncs of the log and ${saves} saves of state.bin`);
  if (saves > later.later.length - 2) { say('NO RESULT: state.bin was saved with nearly every sync, so it hardly ever waited'); red++; }
  const got = cut(run, ALL, undefined, false, true);
  report('state.bin waits', got);
  if (o.waits === 'yes') for (const part of ['branches.bin names a state change', "between the log's sync and the next branches.bin"]) if (!got.tally[part]) { say(`NO RESULT, state.bin waits: in no image: ${part}`); red++; }
  // Only the syncs that no save of state.bin goes with are left out, or state.bin alone would make the store refuse.
  const lone = new Set(later.later.slice(saves)), broken = cut(run, ['lost', 'cut'], call => !lone.has(call), false, true), silent = broken.bad.filter(one => /state changes among them: [1-9]/.test(one)), refused = broken.bad.filter(one => /it refuses to open/.test(one));
  const good = o.waits === 'yes' ? !silent.length && refused.length : silent.length;
  say(`${good ? 'CONTROL as it should be' : 'CONTROL FAILED'}, state.bin waits, the log's lone syncs left out: ${broken.tally.images} images, a promised state change is missing and the store opens ${silent.length} times, it refuses ${refused.length} times${silent.length ? `, for example ${silent[0].slice(0, 200)}` : ''}`);
  if (!good) red++;
  // A branch is deleted while state.bin waits. Its heads may leave state.bin only once branches.bin has it no more.
  const away = record([[['open'], ['first'], ['crowd'], ['put', 13], ['sync'], ['close']], [['open'], ['aside', 3], ['put', 3], ['sync'], ['put', 1], ['sync'], ['delete'], ['put', 2], ['sync'], ['put', 2], ['sync'], ['put', 1], ['sync'], ['kill']]]), gave = cut(away, ALL, undefined, false, true);
  report('a branch is deleted', gave);
  for (const part of ['after the deletion', 'while it is deleted: the branch is whole']) if (!gave.tally[part]) { say(`NO RESULT, a branch is deleted: in no image: ${part}`); red++; }
  const calls = away.parts.at(-1), began = calls.findIndex(call => call.name === 'write' && nameIn(call) === away.acks && textIn(call).startsWith('D ')), hex = Buffer.from('/branches.bin"').toString('hex').replace(/../g, '\\x$&').slice(0, -4);
  const names = new Set(calls.slice(began).filter(call => call.name.startsWith('rename') && call.args.includes(hex)));
  if (began < 0 || !names.size) throw new Error('premise: the deletion saves branches.bin');
  control('a branch is deleted, and branches.bin is never saved again', cut(away, ['lost', 'cut'], call => !names.has(call), false, true), /it refuses to open|is back|of its messages/);
  // A release that doesn't know the name opens the store and writes on, and after it this build again. The power goes in either of the two.
  const large = [['open'], ['first'], ['crowd'], ['put', 13], ['sync'], ['close']], named = [['open'], ['put', 2], ['sync'], ['put', 3], ['sync'], ['kill']];
  for (const [name, build] of o.older.map(one => one.split('='))) {
    const old = Object.assign([['open'], ['put', 3], ['sync'], ['put', 2], ['kill']], { build });
    report(`${name} writes on`, cut(record([large, named, old]), ALL, undefined, false, true));
    report(`${name} wrote on, then this build`, cut(record([large, named, old, [['open'], ['put', 2], ['sync'], ['put', 1], ['sync'], ['put', 2], ['kill']]]), ALL, undefined, false, true));
  }
}

// 5. The first record whose checksum covers the header too, in a store that an old release began.
if (o.old) {
  const began = Object.assign([['open'], ['first'], ['put', 12], ['jobs'], ['sync'], ['put', 6], ['kill']], { build: o.old });
  for (const [name, then] of [['the first patched state', [['open'], ['patched'], ['set', 4], ['sync'], ['set', 2], ['put', 3], ['kill']]], ['the first ending', [['open'], ['end'], ['put', 3], ['sync'], ['put', 2], ['kill']]]]) {
    const run = record([began, then]), got = cut(run, ALL, undefined, true);
    report(name, got);
    // Its front alone is what the round `torn at every byte` has, all of them, so these cuts by chance need not hit it.
    for (const part of ['the first newer record is there', 'the MANIFEST names it, no newer record yet']) if (!got.tally[part]) { say(`NO RESULT, ${name}: in no image ${part}`); red++; }
    control(`${name}, no sync of the folder`, cut(run, ['lost', 'cut'], call => !(call.name === 'fsync' && nameIn(call) === run.store), true), /without the MANIFEST naming it/);
    report(`${name}, torn at every byte`, torn(run));
  }
}

say(red ? `K: ${red} rounds or controls are red` : 'K: everything promised is there, whoever wrote it');
process.exitCode = red ? 1 : 0;
