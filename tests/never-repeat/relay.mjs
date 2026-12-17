// Power cuts of a store that several processes had open, one after the other. What the first one left without a sync, the second one
// promises: its sync() says that everything is on the disk, also what it only found there.
//   node relay.mjs --build <package> --dir <folder>
// Each process is recorded, and the disk is followed over all of them. Then the power goes after any call of the last one.
// In between, one process may tear the end of the log, as a kill in the middle of a write does, and a sync may fail once.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { CALLS, follow, parse, writeImage } from './images.mjs';

const JOURNAL = 'made-up/journal', TORN = 'TORN-HALF', me = fileURLToPath(import.meta.url);
const load = where => createRequire(join(realpathSync(where), 'package.json'))(realpathSync(where)).JsStore;

if (process.argv[2] === '--act') {
  // Every line in `acks` is written after the call returned, so whoever reads it may rely on that call.
  const [, , , where, path, acks, plan] = process.argv, log = openSync(acks, 'a'), say = line => writeSync(log, `${line}\n`);
  let store, n = Number(readFileSync(acks, 'utf8').split('\n').filter(line => line.startsWith('b ')).length), named = readFileSync(acks, 'utf8').split('\n').length;
  for (const [what, many = 1] of JSON.parse(plan)) for (let i = 0; i < many; i++) {
    if (what === 'open') { store = load(where).openOrCreate({ path }); say('o'); }
    if (what === 'first') { store.registerState({ id: 'messages', strategy: 'append_log', deltaSnapshotEvery: 50, fullSnapshotEvery: 100 }); say('r messages'); }
    if (what === 'put') {
      say(`b ${n}`);
      if (n % 2) store.appendJson(JOURNAL, { n, text: 'made up '.repeat(n * 7 % 60) }); else store.appendToStateJson('messages', { n, text: 'made up '.repeat(n * 11 % 90) });
      say(`a ${n++}`);
    }
    if (what === 'sync') for (let left = 4; left; left--) try { store.sync(); say('s'); break; } catch (error) { say(`x ${error.message.slice(0, 80).replaceAll('\n', ' ')}`); }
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
      appendFileSync(join(path, 'records.log'), Buffer.concat([head, type, length, Buffer.from(TORN.repeat(20))]));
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
      if (seen.current !== 'main') store.switchBranch('main');
      seen.ns = [...(seen.states.includes('messages') ? store.getStateJson('messages') ?? [] : []), ...store.getRecordIdsByType(JOURNAL).map(id => store.getRecord(id).payload).filter(payload => payload.length).map(payload => JSON.parse(payload))].map(one => one.n).sort((a, b) => a - b);
      store.close();
      return seen;
    } catch (error) { return { fails: error.message.slice(0, 250) }; }
  });
  writeFileSync(process.argv[5], JSON.stringify(all));
  process.exit(0);
}

const { values: o } = parseArgs({ options: { build: { type: 'string' }, dir: { type: 'string' }, name: { type: 'string', default: 'this build' } } });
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
      process.execPath, me, '--act', o.build, store, acks, JSON.stringify(plan)], { encoding: 'utf8' });
    if (child.status !== 0 && child.signal !== 'SIGKILL' && child.status !== 137) throw new Error(`process ${k} ended with ${child.signal ?? child.status}: ${child.stderr.slice(-600)}`);
    return parse(readFileSync(out, 'latin1'));
  });
  return { room, store, acks, parts, lines: readFileSync(acks, 'utf8').split('\n').filter(Boolean) };
}

/** The power goes after each call of the last process. `less` takes calls out, for a control. */
function cut({ room, store, acks, parts }, modes, less = () => true) {
  const before = parts.slice(0, -1).flat(), last = parts.at(-1).filter(less), images = [], lines = [];
  let torn = false, i = 0;
  // Only calls that touch the store count, so the earlier processes are followed once alone.
  let from = 0, seen = 0;
  follow(before, { root: store, acks, line: () => {}, at: () => from++ });
  follow([...before, ...last], { root: store, acks, line: line => { lines.push(line); if (line === 't') torn = true; }, at: disk => {
    if (seen++ < from) return;
    for (const mode of modes) {
      const to = join(room, `image-${i++}`);
      writeImage(disk, store, to, mode, { next: Math.random, int: most => Math.floor(Math.random() * most) });
      images.push({ to, mode, lines: lines.slice(), torn, call: seen });
    }
  } });
  if (!images.length) throw new Error('premise: the last process changed nothing on the disk');
  const list = join(room, 'list'), out = join(room, 'out');
  writeFileSync(list, images.map(one => one.to).join('\n')); writeFileSync(out, '');
  const logs = images.map(({ to }) => (existsSync(join(to, 'records.log')) ? readFileSync(join(to, 'records.log')) : Buffer.alloc(0)));
  const child = spawnSync(process.execPath, [me, '--look', o.build, list, out], { encoding: 'utf8', maxBuffer: 1 << 28 });
  if (child.status !== 0) throw new Error(`the looking process ended with ${child.signal ?? child.status}: ${child.stderr.slice(-600)}`);
  const tally = {}, bad = [], count = what => { tally[what] = (tally[what] ?? 0) + 1; };
  JSON.parse(readFileSync(out, 'utf8')).forEach((one, k) => {
    const { mode, lines: heard, torn: was, call } = images[k];
    count('images');
    const done = [], states = [], branches = ['main'];
    let promised = 0, synced = -1;
    heard.forEach((line, at) => { const [mark, name] = line.split(' '); if (mark === 'a') done.push(Number(name)); if (mark === 's') { promised = done.length; synced = at; } if (mark === 'r') states.push(name); if (mark === 'k') branches.push(name); });
    // Only a sync of the last process, after the tearing, promises that the torn end is gone for good.
    const cleaned = was && synced > heard.indexOf('t');
    const wrong = [];
    if (one.refuses) { if (mode === 'hole') { count('a hole: it refuses to open'); return; } wrong.push(`it refuses to open: ${one.refuses}`); }
    else if (one.fails) wrong.push(`it opens and can't be read: ${one.fails}`);
    else {
      const missing = done.slice(0, promised).filter(n => !one.ns.includes(n));
      if (missing.length) wrong.push(`promised and missing: ${missing.length}, the first ${missing[0]}`);
      if (one.ns.some((n, at) => n !== at)) wrong.push(`a gap or a double: ${one.ns.join(' ').slice(0, 120)}`);
      const lost = [...states.filter(name => !one.states.includes(name)), ...branches.filter(name => !one.branches.includes(name))];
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
const report = (name, { tally, bad }) => { if (!tally['with a promise']) { say(`NO RESULT, ${name}: no image with a promise`); red++; } say(`${o.name}, ${name}: ${Object.entries(tally).map(([what, n]) => `${what} ${n}`).join(', ')}`); for (const one of bad.slice(0, 6)) say(`BAD ${name}: ${one}`); if (bad.length) red++; };
const control = (name, { tally, bad }, sign) => { const caught = bad.filter(one => sign.test(one)).length; say(`${caught ? 'CONTROL as it should be' : 'CONTROL FAILED'}, ${name}: ${tally.images} images, ${caught} show it${caught ? `, for example ${bad.find(one => sign.test(one)).slice(0, 160)}` : ''}`); if (!caught) red++; };
/** The syncs of the log in the last process: while it opened, and later. */
const syncs = ({ parts, acks }) => { const calls = parts.at(-1), opened = calls.findIndex(call => call.name === 'write' && nameIn(call) === acks && textIn(call).startsWith('o')); return { calls, opened, opening: calls.slice(0, opened).filter(onLog), later: calls.slice(opened).filter(onLog) }; };
const ALL = ['lost', 'cut', 'zeros', 'hole'], A = [['open'], ['first'], ['put', 12], ['sync'], ['put', 15], ['kill']];

// 1. A writes and is killed. B only opens and syncs. Everything of A's is promised then.
const one = record([A, [['open'], ['sync'], ['put', 4], ['kill']]]), first = syncs(one);
say(`${o.name}: the second process synced the log ${first.opening.length} times while it opened and ${first.later.length} times in its sync()`);
report('found and promised', cut(one, ALL));
control('no sync of the log in the second process', cut(one, ['lost', 'cut'], call => !onLog(call)), /promised and missing/);
if (!first.later.length) control('no sync of the log while it opens', cut(one, ['lost', 'cut'], call => !first.opening.includes(call)), /promised and missing/);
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
for (const name of ['fsync', 'fdatasync']) {
  const calls = whole.parts.at(-1), opened = syncs(whole).opened, before = calls.slice(0, opened).filter(call => call.name === name).length, all = calls.filter(call => call.name === name).length;
  for (let n = before + 1; n <= all; n++) {
    const run = record([A, plan], [name, n]), got = cut(run, ['lost', 'cut']);
    places++;
    if (run.lines.some(line => line.startsWith('x '))) told++;
    for (const [what, many] of Object.entries(got.tally)) failed.tally[what] = (failed.tally[what] ?? 0) + many;
    failed.bad.push(...got.bad.map(text => `${name} ${n} fails, ${text}`));
    gone(run.room);
  }
}
if (!places) throw new Error('premise: there are syncs that can fail');
say(`${o.name}: ${places} places where a sync can fail, ${told} times the caller was told`);
report('a sync that failed once', failed);

// 4. Many saves with nothing new in the log, by a process that wrote and by one that only found the store.
report('saves with nothing new', cut(record([A, [['open'], ['put', 6], ['sync'], ['save', 24], ['kill']]]), ALL));
report('saves in a store it only found', cut(record([A, [['open'], ['save', 12], ['sync'], ['kill']]]), ALL));
say(red ? `K: ${red} rounds or controls are red` : 'K: everything promised is there, whoever wrote it');
process.exitCode = red ? 1 : 0;
