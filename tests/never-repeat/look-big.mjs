// Asks the look before the first open on one large made-up store: is it right, how long does it take, how much memory does it need?
//   node look-big.mjs --tool <missing.py> --build <package> --writer <tests/crash/writer.mjs> --dir <folder> [--gib 6] [--small 1]
// The store: state.bin 18.5 MB, state-indexes.bin about 130 MB, a log of --gib. A second one of --small GiB has only tiny records.
// The log is damaged in place and mended after each case, so nothing is copied but the small files.
import { spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, fstatSync, ftruncateSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ANSWERS, counted, walk } from './truth.mjs';

const load = where => createRequire(join(realpathSync(where), 'package.json'))(realpathSync(where)).JsStore;
const SIDE = ['branches.bin', 'state.bin', 'state-indexes.bin'];
if (process.argv[2] === '--more') {
  // The state files stay as they were at the last save, branches.bin goes on. The last twenty records were never promised.
  const [, , , where, path, side] = process.argv, store = load(where).open({ path });
  const write = n => n % 3 ? store.appendJson('made-up/journal', { n, text: 'made up '.repeat(1 + n * 7919 % 900) }) : store.appendToStateJson('busy', { k: `${n}`, text: 'made up '.repeat(1 + n * 7919 % 300) });
  const saves = new Set();
  for (let n = 0; n < 3000; n++) { write(n); if (n % 100 === 99) { store.sync(); saves.add(statSync(join(path, 'state.bin')).mtimeMs); } }
  writeFileSync(join(side, 'saves'), String(saves.size));
  for (const file of SIDE) copyFileSync(join(path, file), join(side, file));
  writeFileSync(join(side, 'size'), String(statSync(join(path, 'records.log')).size));
  for (let n = 3000; n < 3020; n++) write(n);
  process.kill(process.pid, 'SIGKILL');
}
if (process.argv[2] === '--open') {
  const began = Date.now();
  try { load(process.argv[3]).open({ path: process.argv[4] }); console.log(`opens, ${((Date.now() - began) / 1000).toFixed(1)} s`); } catch (error) { console.log(`refuses, ${((Date.now() - began) / 1000).toFixed(1)} s: ${error.message.replaceAll(process.argv[4], 'STORE').slice(0, 160)}`); }
  process.kill(process.pid, 'SIGKILL');
}
const { values: o } = parseArgs({ options: { tool: { type: 'string' }, build: { type: 'string' }, writer: { type: 'string' }, dir: { type: 'string' }, gib: { type: 'string', default: '6' }, small: { type: 'string', default: '1' } } });
mkdirSync(o.dir, { recursive: true });
const DIR = join(realpathSync(o.dir), `large-${process.pid}`), me = fileURLToPath(import.meta.url), say = text => console.log(`${new Date().toISOString().slice(11, 19)} ${text}`), mb = n => `${(n / 1e6).toFixed(1)} MB`;
mkdirSync(DIR);
const run = (command, args) => { const one = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 1 << 28 }); if (one.error) throw one.error; return one; };
/** Runs the tool and measures it: seconds, seconds of computing, and the most memory it held. */
const MEASURE = 'import resource,subprocess,sys,time\nt=time.time()\nr=subprocess.run(sys.argv[1:],capture_output=True,text=True)\nu=resource.getrusage(resource.RUSAGE_CHILDREN)\nprint(r.returncode,round(time.time()-t,2),round(u.ru_utime+u.ru_stime,2),u.ru_maxrss//1024)\nprint(r.stdout or r.stderr)';
function ask(store) {
  const print = () => readdirSync(store).sort().map(name => { const is = statSync(join(store, name)); return `${name} ${is.size} ${is.mtimeMs}`; }).join('\n');
  const before = print(), one = run('python3', ['-c', MEASURE, 'python3', '-I', o.tool, store]), [numbers, ...text] = one.stdout.trim().split('\n'), [code, wall, busy, most] = numbers.split(' ').map(Number);
  return { code, wall, busy, most, number: Number(/^(\d+) RECORDS MISSING/.exec(text[0])?.[1] ?? NaN), text: text.join(' / ').replaceAll(store, 'STORE').slice(0, 330), changed: print() !== before };
}
/** The frame of every record of a log that is whole. */
function frames(path) {
  const file = openSync(path, 'r'), size = fstatSync(file).size, all = [], head = Buffer.alloc(400), two = Buffer.alloc(2);
  for (let at = 0; at < size;) {
    readSync(file, head, 0, 400, at);
    if (head.toString('latin1', 0, 4) !== 'REC\0') throw new Error(`premise: no record begins at ${at}`);
    const named = 40 + head.readUInt16LE(38);
    let end = at + named + 5 + head.readUInt32LE(named + 1);
    for (let list = 0; list < 2; list++) { readSync(file, two, 0, 2, end); end += 2 + 8 * two.readUInt16LE(0); }
    all.push({ at, named: at + named, end: end + 4, sequence: Number(head.readBigUInt64LE(14)), branch: Number(head.readBigUInt64LE(22)) });
    at = end + 4;
  }
  closeSync(file);
  return all;
}
const make = (store, more) => {
  const file = join(DIR, 'config.json');
  writeFileSync(file, JSON.stringify({ module: realpathSync(o.build), store, acks: `${store}-acks`, until: 0, create: true, large: true, seed: 1, burst: 0, size: 1200, kinds: [], views: true, ...more }));
  const { status, signal, stderr } = run(process.execPath, [o.writer, file]);
  if (status !== 0) throw new Error(`the writer ended with ${signal ?? status}: ${stderr.slice(-600)}`);
};
let wrong = 0;

const store = join(DIR, 'store'), side = join(DIR, 'side'), log = join(store, 'records.log');
mkdirSync(side);
make(store, { heavy: 315_000, pad: 32_000, filler: Math.floor(Number(o.gib) * 2 ** 30 / 32_060), crowd: { states: 1000, bytes: 18.5e6 } });
const more = run(process.execPath, [me, '--more', o.build, store, side]);
if (more.signal !== 'SIGKILL') throw new Error(`the second writer ended with ${more.status}: ${more.stderr.slice(-600)}`);
const size = Number(readFileSync(join(side, 'size'), 'utf8')), all = frames(log), full = statSync(log).size, heads = counted(store);
say(`the store: records.log ${mb(full)} with ${all.length} records, ${SIDE.map(name => `${name} ${mb(statSync(join(store, name)).size)}`).join(', ')}, ${heads.size} branches; then 3,000 promised records with 30 syncs, of which ${readFileSync(join(side, 'saves'), 'utf8')} saved state.bin`);
const promised = all.filter(one => one.end <= size);
const file = openSync(log, 'r+');
const put = (bytes, at) => { for (let done = 0; done < bytes.length;) done += writeSync(file, bytes, done, bytes.length - done, at + done); };
const get = (at, long) => { const bytes = Buffer.alloc(long); for (let done = 0; done < long;) done += readSync(file, bytes, done, long - done, at + done); return bytes; };
const end = n => promised.at(-n), before = bytes => promised.findLast(one => one.at < full - bytes && one.end - one.at > 20_000), page = at => Math.ceil(at / 4096) * 4096;
const cut = (at, zeros) => ({ from: at, zeros });
const CASES = [
  ['as the writer left it, nothing read before', null, 0],
  ['the same again', null, 0],
  ['the last promised record is cut in half', cut(end(1).at + 30), 1],
  ['the last 50 promised records are gone', cut(end(50).at), 1],
  ['zeros from the middle of the last promised record on', cut(end(1).at + 45, true), 1],
  ['the front of a record that was never promised, then zeros', cut(all[promised.length].named, true), 0],
  ['only 9 bytes of a record that was never promised, then zeros', cut(all[promised.length].at + 9, true), 0],
  ['the front of the last promised record, then zeros', cut(end(1).named, true), 1],
  ['the front of the last promised record, a hole, then its own rest, and nothing after it', { from: end(1).named, rest: end(1).end }, 1],
  ['a page of zeros in a content, 100 MB before the end', { page: page(before(100e6).at + 100) }, 2],
  ['a page of zeros over the front of a record, 1 GB before the end', { page: page(before(1e9).at) - 4096 + (page(before(1e9).at) - before(1e9).at < 40 ? 4096 : 0) }, 2],
  ['a page of zeros in a content, 1 GB before the end, long since saved', { page: page(before(1e9).at + 100), limit: true }, 2],
  ['cut off 200 MB before the end, before the last save of state.bin', cut(before(200e6).at + 500), 1],
];
for (const [what, damage, want] of CASES) {
  const from = damage?.from ?? damage?.page;
  // An open cuts the log back to where the damaged record begins, so everything from there on is written again.
  const base = damage && (damage.page ?? all.findLast(one => one.at <= from).at), kept = damage ? get(base, damage.page !== undefined ? 4096 : full - base) : null;
  if (damage) { if (damage.page !== undefined || damage.zeros) put(Buffer.alloc(base + kept.length - from), from); else if (damage.rest) { ftruncateSync(file, damage.rest); put(Buffer.alloc(Math.min(40, damage.rest - from - 10)), from); } else ftruncateSync(file, from); }
  if (what.endsWith('nothing read before')) say(`the system's memory of files is emptied: ${run('sudo', ['-n', 'sh', '-c', 'echo 3 > /proc/sys/vm/drop_caches']).status === 0}`);
  const said = ask(store), lost = want === 1 ? promised.filter(one => one.end > from).length : 0;
  const right = said.code === want && (want !== 1 || said.number === lost) && !said.changed;
  if (!right && !damage?.limit) wrong++;
  say(`${right ? 'right' : damage?.limit ? 'BEYOND ITS LIMIT' : 'WRONG'}: ${what}${lost ? ` (${lost} promised ones)` : ''}: ${said.wall} s, ${said.busy} s of computing, ${said.most} MB of memory | ${said.text}${said.changed ? ' | IT CHANGED SOMETHING' : ''}`);
  say(`       the build: ${run(process.execPath, [me, '--open', o.build, store]).stdout.trim()}`);
  if (damage) put(kept, base); else if (statSync(log).size !== full) throw new Error('premise: an open of the whole store changed the length of its log');
  for (const name of SIDE) copyFileSync(join(side, name), join(store, name));
  // Is the log whole again? The last 3,000 records are looked at with their contents, and the damaged page byte for byte.
  const near = all[all.length - 3000].at, whole = walk(get(near, full - near));
  if (statSync(log).size !== full || whole.length !== 3000 || near + whole.at(-1).end !== full || (damage && !get(base, kept.length).equals(kept))) throw new Error(`mended wrongly after: ${what}`);
}
closeSync(file);
rmSync(store, { recursive: true });

const tiny = join(DIR, 'tiny');
make(tiny, { heavy: 1000, pad: 300, filler: Math.floor(Number(o.small) * 2 ** 30 / 385) });
const said = ask(tiny);
if (said.code !== 0) wrong++;
say(`${said.code === 0 ? 'right' : 'WRONG'}: a log of ${mb(statSync(join(tiny, 'records.log')).size)} in tiny records: ${said.wall} s, ${said.busy} s of computing, ${said.most} MB of memory | ${said.text}`);
rmSync(DIR, { recursive: true });
console.log(wrong ? `THE TOOL IS WRONG in ${wrong} cases` : `the tool is right in every case (${ANSWERS.join(', ')})`);
process.exitCode = wrong ? 1 : 0;
