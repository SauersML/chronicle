// The yardstick for "a memory that never repeats itself". Linux only.
//   node yard.mjs age   --build <package> --name <text> --age day|month|year|tenyears [--shape full|count] [--body whole|chunked|none]
//                       --dir <folder> [--looks 1000] [--look-seconds 600] [--set '{"turns":100}'] [--old name=<package>]...
//                       [--from <package> [--convert '<command>']]
//   node yard.mjs damage --build <package> --name <text> --age month --dir <folder> [--hurts 60] [--looks 100] [--set '{...}']
//   node yard.mjs kills --build <package> --name <text> --dir <folder> [--kills 1000] [--rounds write,open,steps,power,convert]
//                       [--wide] [--journal] [--beside <package>] [--body whole|chunked|state] [--broken late|nosync|nologsync|lonelog] [--from <package> [--convert '<command>']]
// `--wide` makes the files beside the log larger than 1 MiB. `--beside` opens a copy of each killed store too, and it is BAD if
// only --build refuses it. With one round alone, all of --kills go to it.
// `--from` lives the life with an older package and then converts: `--convert` gets the store's path as its last word. Without
// it, the first open, sync and close by --build is the conversion. `--broken` is the control: such a run must find losses.
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, statSync, truncateSync, writeFileSync, writeSync, closeSync, copyFileSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { acknowledged } from './drive.mjs';
import { CALLS, MODES, follow, loneLogSyncs, parse, writeImage } from './images.mjs';
import { settings } from './life.mjs';
import { ANSWERS, ask, counted, counts, gone as goneOf, unclear, walk, held, kind } from './truth.mjs';

const { values: o, positionals: [what] } = parseArgs({ allowPositionals: true, options: { build: { type: 'string' }, repairs: { type: 'string' }, ends: { type: 'boolean', default: false }, look: { type: 'string' }, first: { type: 'string', default: '0' }, name: { type: 'string' }, age: { type: 'string', default: 'day' }, shape: { type: 'string', default: 'full' }, body: { type: 'string', default: 'whole' },
  dir: { type: 'string' }, looks: { type: 'string', default: '1000' }, 'look-seconds': { type: 'string', default: '600' }, set: { type: 'string', default: '{}' }, old: { type: 'string', multiple: true, default: [] }, from: { type: 'string' }, convert: { type: 'string' },
  kills: { type: 'string', default: '1000' }, hurts: { type: 'string', default: '60' }, rounds: { type: 'string', default: 'write,open,steps,power' }, broken: { type: 'string' }, beside: { type: 'string' }, untouched: { type: 'boolean', default: false }, refuses: { type: 'boolean', default: false }, lives: { type: 'string' }, times: { type: 'string', default: '8' }, keep: { type: 'string' }, reader: { type: 'string', default: 'close' }, wide: { type: 'boolean', default: false }, journal: { type: 'boolean', default: false }, workers: { type: 'string', default: '4' } } });
if (!o.dir || !o.build || !['age', 'kills', 'damage'].includes(what)) throw new Error('say age, kills or damage, --build and --dir');
const BUILD = realpathSync(o.build);
const FROM = o.from ? realpathSync(o.from) : null;
const BESIDE = o.beside ? realpathSync(o.beside) : null;
mkdirSync(o.dir, { recursive: true });
const DIR = join(realpathSync(o.dir), `yard-${process.pid}`);
mkdirSync(DIR);
const DRIVE = fileURLToPath(new URL('./drive.mjs', import.meta.url));
const say = text => console.log(`${new Date().toISOString().slice(11, 19)} ${text}`);
const mb = bytes => (bytes >= 1e10 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes >= 1e7 ? `${Math.round(bytes / 1e6)} MB` : `${(bytes / 1e6).toFixed(2)} MB`);
const wipe = path => { if (!path.startsWith(`${DIR}/`)) throw new Error(`not mine: ${path}`); rmSync(path, { recursive: true, force: true }); };
const rand = (...key) => createHash('sha256').update(key.join('/')).digest().readUInt32LE(0) / 2 ** 32;
let files = 0;
const paramsFile = params => { const file = join(DIR, `p${files++}.json`); writeFileSync(file, JSON.stringify(params)); return file; };
const NODE = ['--max-old-space-size=12000', DRIVE];
const answers = { all: 0, late: 0, came: [] };
/** Run one step to its end and give back its JSON, or what went wrong. */
const step = (mode, params) => new Promise(resolve => {
  const child = spawn(process.execPath, [...NODE, mode, paramsFile(params)], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', part => { out += part; });
  child.stderr.on('data', part => { err += part; });
  const answer = () => { try { return JSON.parse(out.trim().split('\n').at(-1)); } catch { return undefined; } };
  const judge = (code, signal) => {
    const value = answer(), raw = { code, signal, out, err };
    if (code === 0 && value) return { ...value, raw };
    return { failed: `${signal ?? code}: ${err.split('\n').filter(line => /Error|error|panick|fatal/i.test(line)).slice(0, 2).join(' ').slice(0, 500) || err.slice(0, 300)}`, raw };
  };
  // The process may be gone before all it said has arrived here. Only `close` comes after the last of it. This test used to
  // take the answer at `exit`: `--reader exit` still does, and otherwise `early` says what it would have concluded.
  let early = null, had = 0;
  child.on('exit', (code, signal) => {
    answers.all++; had = out.length;
    const then = judge(code, signal);
    if (then.failed && code === 0) { early = then.failed; answers.late++; }
    if (o.reader === 'exit') resolve(then);
  });
  child.on('close', (code, signal) => {
    const whole = judge(code, signal);
    if (early !== null) { whole.early = early; answers.came.push(`${had} characters at exit, ${out.length} at close, ${whole.failed ? `still no answer (${JSON.stringify(out.slice(0, 200))})` : 'the whole answer'}`); }
    if (whole.failed && code === 0) whole.failed = `it ended with 0 and gave no answer. All it said: ${JSON.stringify(out.slice(0, 300))}`;
    resolve(whole);
  });
});
const copy = (from, to) => { const { status, stderr } = spawnSync('cp', ['-a', '--reflink=auto', from, to], { encoding: 'utf8' }); if (status) throw new Error(stderr); };
const cold = () => spawnSync('sudo', ['-n', 'sh', '-c', 'echo 3 > /proc/sys/vm/drop_caches'], { stdio: 'ignore' }).status === 0;
const sizeOf = path => { let sum = 0; for (const name of existsSync(path) ? readdirSync(path, { recursive: true }) : []) sum += statSync(join(path, name), { throwIfNoEntry: false })?.size ?? 0; return sum; };
const CONVERTER = o.convert ? null : fileURLToPath(new URL('./first-open.mjs', import.meta.url));
const convertCommand = store => (o.convert ? ['sh', ['-c', `${o.convert} "$0"`, store]] : [process.execPath, [CONVERTER, BUILD, store]]);

async function age() {
  if (o.body === 'state') throw new Error('--body state is for `kills`');
  const config = settings(o.age, o.shape, { body: o.body, ...JSON.parse(o.set) });
  const store = join(DIR, 'store'), moments = join(DIR, 'moments.json');
  say(`=== ${o.name}, ${o.age}, ${o.shape}, bodies ${o.body}: ${config.days} days, ${config.lived} of them lived in full`);
  const wrote = await step('write', { module: FROM ?? BUILD, store, config, moments: Number(o.looks), out: moments });
  if (wrote.failed) { say(`writing FAILED: ${wrote.failed}`); process.exitCode = 1; return; }
  const row = (name, one) => `${name.padEnd(20)} ${String(one.n).padStart(6)} x  written ${mb(one.given).padStart(9)}  new ${mb(one.fresh).padStart(9)}  W ${one.fresh ? (one.given / one.fresh).toFixed(1) : '-'}`;
  for (const day of wrote.days) if (day === wrote.days[0] || day === wrote.days.at(-1) || wrote.days.length < 12 || wrote.days.indexOf(day) % Math.ceil(wrote.days.length / 8) === 0)
    say(`day ${day.age + 1}: W ${(day.given / day.fresh).toFixed(1)}  (written ${mb(day.given)}, at the disk ${mb(day.disk)}, new ${mb(day.fresh)}, ${day.seconds} s; store ${mb(day.size.sum)} in ${day.size.files} files; state.bin ${mb(day.state['state.bin']?.[1] ?? 0)}, indexes ${mb(day.state['state-indexes.bin']?.[1] ?? 0)})`);
  const last = wrote.days.at(-1);
  for (const [name, one] of Object.entries(last.kinds).sort((a, b) => b[1].given - a[1].given)) say(`  ${row(name, one)}`);
  for (const [name, one] of Object.entries(last.files).filter(([, one]) => one.n).sort((a, b) => b[1].given - a[1].given)) say(`  file ${name.padEnd(20)} ${String(one.n).padStart(6)} times  written ${mb(one.given).padStart(9)}  W ${(one.given / last.fresh).toFixed(2)} of the whole${one.inPlace ? `, ${one.inPlace} times in place, not counted here` : ''}`);
  if (last.device) say(`last day at the device, with the file system's journal: ${mb(last.device)}, W ${(last.device / last.fresh).toFixed(1)}; ${last.syncs} syncs, ${((last.device - last.given) / Math.max(1, last.syncs) / 1000).toFixed(1)} kB each beyond what was written`);
  say(`leaps: written ${mb(wrote.leaps.given)}, new ${mb(wrote.leaps.fresh)}. close: written ${mb(wrote.closing.given)}. operations ${wrote.ops}. store ${mb(wrote.size.sum)} in ${wrote.size.files} files`);
  if (FROM) {
    const before = join(DIR, 'before');
    copy(store, before);
    const [command, args] = convertCommand(store);
    const started = performance.now();
    let most = 0;
    const child = spawn('/usr/bin/time', ['-f', 'peak %M', command, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    for (const pipe of [child.stdout, child.stderr]) pipe.on('data', part => { text += part; });
    const watch = setInterval(() => { most = Math.max(most, sizeOf(store)); }, 500);
    const code = await new Promise(resolve => child.on('exit', resolve));
    clearInterval(watch);
    say(`C conversion: ${code === 0 ? 'done' : `FAILED ${text.slice(0, 400)}`} in ${((performance.now() - started) / 1000).toFixed(1)} s, memory ${Math.round(Number(/peak (\d+)/.exec(text)?.[1] ?? 0) / 1024)} MB, store ${mb(sizeOf(before))} -> ${mb(sizeOf(store))}, largest on the way ${mb(most)}`);
  }
  for (const [label, prepare] of [['cold', cold], ['warm', () => true]]) {
    if (!prepare()) { say(`O ${label}: the cache can't be emptied here`); continue; }
    const one = await step('open', { module: BUILD, store, moments });
    if (one.failed) { say(`O ${label} FAILED: ${one.failed}`); process.exitCode = 1; continue; }
    if (one.wrong.length) process.exitCode = 1;
    if (one.digits.length) say(`only the last digit of a fraction changed: ${one.digits.join(', ')}`);
    say(`O ${label}: ${one.total} ms (open ${one.opened}, newest 200 ${one.tail}, ${Object.entries(one.states).map(([state, took]) => `${state} ${took}`).join(', ')}); memory: node ${one.memory.node}, after open ${one.memory.open}, all read ${one.memory.all} MB${one.wrong.length ? `; WRONG: ${one.wrong.join(', ')}` : '; all as written'}`);
  }
  const looked = await step('look', { module: BUILD, store, moments, seconds: Number(o['look-seconds']), count: Number(o.looks) });
  if (looked.failed || looked.wrong || looked.badBodies) process.exitCode = 1;
  say(looked.failed ? `T FAILED: ${looked.failed}` : `T: ${looked.looks} of ${looked.of} moments on ${looked.branches} branches, ${looked.wrong} states WRONG${looked.digits ? `, ${looked.digits} with only the last digit of a fraction changed` : ''}${looked.wrong ? ` (${looked.first.join('; ')})` : ''}; bodies ${looked.bodies}, ${looked.badBodies} bad; one moment takes ${looked.median} ms (median), ${looked.slowest} ms (slowest); mean by state ${JSON.stringify(looked.mean)}; memory ${looked.memory.looks} MB`);
  for (const old of o.old) {
    const [name, path] = old.split('=');
    const away = join(DIR, `old-${name}`);
    copy(store, away);
    const one = await step('look', { module: realpathSync(path), store: away, moments, seconds: 60, count: 40 });
    say(`R ${name}: ${one.failed ? `refuses to open: ${one.failed}` : one.wrong || one.badBodies ? `${one.silent ? `READS WRONGLY, ${one.silent} times without an error` : 'opens it, and refuses with an error'}: ${one.wrong} states, ${one.badBodies} of ${one.bodies} bodies (${[...one.first, ...one.firstBody].slice(0, 2).join('; ')})` : `reads all ${one.looks} moments and ${one.bodies} bodies right`}`);
    wipe(away);
  }
  const touched = join(DIR, 'touched');
  copy(store, touched);
  const one = await step('touch', { module: BUILD, store: touched });
  say(one.failed ? `M FAILED: ${one.failed}` : `M: a write to the largest list: append ${one.append} ms, edit ${one.edit} ms, sync ${one.sync} ms, ${mb(one.given)} written; memory after open ${one.memory.open} MB, at the writes ${one.memory.writes} MB`);
}

// ---- damage ----
/** One byte is broken somewhere in the log, once and again. How much of the memory is gone with it? */
async function damage() {
  const config = settings(o.age, o.shape, { body: 'none', ...JSON.parse(o.set) });
  const store = join(DIR, 'store'), moments = join(DIR, 'moments.json'), hurts = Number(o.hurts), looks = o.looks === '1000' ? 100 : Number(o.looks);
  const wrote = await step('write', { module: BUILD, store, config, moments: 1000, out: moments });
  if (wrote.failed) { say(`writing FAILED: ${wrote.failed}`); process.exitCode = 1; return; }
  const log = join(store, 'records.log'), size = statSync(log).size, starts = [];
  const file = openSync(log, 'r'), head = Buffer.alloc(300);
  // Where each record begins and where its content lies.
  for (let at = 0; at < size;) {
    const got = readSync(file, head, 0, 300, at);
    if (head.toString('latin1', 0, 4) !== 'REC\0') throw new Error(`no record at ${at}`);
    const lengthAt = 40 + head.readUInt16LE(38) + 1, content = at + lengthAt + 4, length = head.readUInt32LE(lengthAt);
    if (got < lengthAt + 4) throw new Error('a record head longer than thought');
    starts.push([at, content, length]);
    let end = content + length;
    for (let n = 0; n < 2; n++) { readSync(file, head, 0, 2, end); end += 2 + 8 * head.readUInt16LE(0); }
    at = end + 4;
  }
  closeSync(file);
  say(`=== ${o.name}, damage, ${o.age}: ${starts.length} records, log ${mb(size)}, ${hurts} times one broken byte, each time every value of today and ${looks} earlier moments`);
  const sum = { refuses: 0, nothing: 0, today: 0, now: [0, 0], then: [0, 0], shares: [], states: {}, wrong: 0 };
  let next = 0;
  await Promise.all(Array.from({ length: Number(o.workers) }, async (_, worker) => {
    while (next < hurts) {
      const n = next++, mine = join(DIR, `hurt-${worker}`);
      copy(store, mine);
      // Bytes break where bytes are, so a large record is hit more often than a small one. Every fourth time it is a record's
      // head: its type, branch, number and links. A checksum of the content alone doesn't notice that.
      const inHead = n % 4 === 3, spot = inHead ? starts[Math.floor(rand('spot', n) * starts.length)][0] : Math.floor(rand('spot', n) * size);
      let low = 0, high = starts.length - 1;
      while (low < high) { const middle = (low + high + 1) >> 1; if (starts[middle][0] <= spot) low = middle; else high = middle - 1; }
      const [begin, content, length] = starts[low], at = inHead ? begin + Math.floor(rand('head', n) * (content - begin)) : Math.min(Math.max(spot, content), content + Math.max(0, length - 1));
      const hurt = openSync(join(mine, 'records.log'), 'r+'), one = Buffer.alloc(1);
      readSync(hurt, one, 0, 1, at); one[0] ^= 0x20; writeSync(hurt, one, 0, 1, at); closeSync(hurt);
      const seen = await step('damage', { module: BUILD, store: mine, moments, count: looks });
      wipe(mine);
      if (seen.failed) { say(`hurt ${n} FAILED: ${seen.failed}`); process.exitCode = 1; continue; }
      if (seen.refuses) { if (!sum.refuses++) say(`it refuses to open: ${seen.refuses}`.slice(0, 300)); continue; }
      const lost = part => Object.values(part.lost).reduce((all, many) => all + many, 0), [now, then] = [lost(seen.now), lost(seen.then)];
      if (!now && !then) sum.nothing++;
      if (now) sum.today++;
      sum.now[0] += now; sum.now[1] += seen.now.of; sum.then[0] += then; sum.then[1] += seen.then.of; sum.shares.push(then / seen.then.of);
      for (const [state, many] of [...Object.entries(seen.now.lost), ...Object.entries(seen.then.lost)]) sum.states[state] = (sum.states[state] ?? 0) + many;
      if (seen.wrong.length) { sum.wrong++; process.exitCode = 1; say(`READS WRONGLY after a broken byte at ${at}${inHead ? `, byte ${at - begin} of a record's head` : ''}: ${seen.wrong.slice(0, 3).join('; ')}`); }
    }
  }));
  const opened = sum.shares.length, percent = ([some, all]) => `${(100 * some / Math.max(1, all)).toFixed(2)} %`;
  sum.shares.sort((a, b) => a - b);
  say(`damage: ${sum.refuses} of ${hurts} times the store doesn't open at all${opened ? `. Of the ${opened} times it opens: ${sum.nothing} times nothing is missing, ${sum.today} times a value of today is. Values of today that can't be read: ${percent(sum.now)}. Earlier values: ${percent(sum.then)} on average, ${(100 * sum.shares.at(-1)).toFixed(1)} % at worst. By state: ${JSON.stringify(sum.states)}. Wrong reads: ${sum.wrong}` : ''}`);
}

// ---- kills ----
const tally = {}, bad = [], where = {};
let silent = 0, missed = 0;
/** Rounds that checked less than they were asked to. They prove nothing, so they may not end green. */
const tooFew = [];
const proven = { message: 0, entry: 0 };
/** In how many images the log alone held a promise of each kind. What never rested on it can't go missing with it. */
const rested = { message: 0, entry: 0 };
const count = (round, outcome) => { (tally[round] ??= {})[outcome] = (tally[round][outcome] ?? 0) + 1; };
const note = (round, result, detail) => {
  if (result.bad || result.failed) { const opened = !/^it does not open/.test(result.bad ?? 'it does not open'); count(round, 'BAD'); if (opened) silent++; bad.push(`${round} ${detail}: ${result.bad ?? result.failed}`); if (bad.length <= 12 || (opened && silent <= 6)) say(`BAD ${bad.at(-1)}`.slice(0, 900)); return false; }
  count(round, result.unborn ? 'nothing there yet' : 'right');
  if (result.unsyncedLost) count(round, 'of these, writes after the last sync gone');
  if (result.softBodies) count(round, 'of these, a body gone that was stored after the last sync');
  if (result.indexes === 'made again') count(round, 'of these, an index was gone and made again');
  if (result.inflight) count(round, 'of these, the body in flight went in again');
  return !result.unborn;
};
const tiny = (seed, more = {}) => settings('day', 'tiny', { seed, body: o.body, ...(o.body === 'chunked' && { bodyBytes: 250_000 }), ...(o.wide && { crowd: 9000 }), ...(o.journal && { journal: { perTurn: 3 } }), ...JSON.parse(o.set), ...more });
/** A life in which bodies come in many new pieces and syncs are rare, so that the thread that stores bodies is the one that gets killed. Only with `--rounds pieces` alone. */
const piecesLife = seed => tiny(seed, { body: 'chunked', bodyBytes: 150_000, messageScale: 6, syncEvery: 10, sideEvery: 1000 });
/** Start a step, and end it `after` ms after it says go, or not at all. Gives back how it ended. */
const killed = (mode, params, after, wrap = []) => new Promise(resolve => {
  const args = [process.execPath, DRIVE, mode, paramsFile({ ...params, waits: true })];
  const [command, ...rest] = [...wrap, ...args];
  const child = spawn(command, rest, { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let err = '', started = 0, timer;
  child.stderr.on('data', part => { err += part; });
  const stop = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* it has ended */ } };
  createInterface({ input: child.stdout }).on('line', line => { if (line === 'go') { started = performance.now(); if (after !== null) timer = setTimeout(stop, after); } });
  child.on('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal, err, took: performance.now() - started }); });
});
/** How far the log had run ahead of the last save of state.bin, as the syncs that were heard show it. */
const behind = {};
function lag(round, lines, store) {
  const all = (behind[round] ??= { syncs: 0, putOff: 0, bytes: [] });
  let saved = null, before = null;
  for (const line of lines.slice(Math.max(0, lines.lastIndexOf('o')))) {
    if (line[0] !== 's') continue;
    const files = JSON.parse(line.slice(line.indexOf('{')));
    const [state, log] = [files['state.bin']?.[0], files['records.log']?.[1]];
    all.syncs++;
    if (before && log > before.log && state === before.state) all.putOff++;
    if (state !== before?.state) saved = log;
    before = { state, log };
  }
  if (saved !== null) all.bytes.push(Math.max(0, (statSync(join(store, 'records.log'), { throwIfNoEntry: false })?.size ?? 0) - saved));
}
const lagText = round => { const all = behind[round]; if (!all?.bytes.length) return ''; all.bytes.sort((a, b) => a - b); return ` Of ${all.syncs} syncs ${all.putOff} left state.bin as it was; at the kill the log was ${mb(all.bytes[all.bytes.length >> 1])} ahead of it (median), ${mb(all.bytes.at(-1))} at most.`; };
/** The other package on a copy of the same store: only this build refusing it is a loss. */
let halfRecords = 0;
function compare(round, mine, other, detail) {
  for (const [who, one] of [['', mine], [', in the other package', other]]) if (one?.unreadable) { count(round, `an unfinished record passes for a whole one that can't be read${who}`); if (halfRecords++ < 8) say(`UNFINISHED RECORD ${round} ${detail}${who}: ${JSON.stringify(one.unreadable)}, promised entries missing: ${one.entriesGone ?? 0}, otherwise ${one.bad ?? one.failed ?? 'right'}`); }
  if (!other) return true;
  const [healed, old] = o.repairs === 'other' ? [other, mine] : [mine, other];
  if (o.repairs && !healed.unreadable && old.unreadable) count(round, 'the repaired package has no record that the old one leaves unreadable');
  else if (JSON.stringify(mine.unreadable) !== JSON.stringify(other.unreadable) && ![mine, other].some(one => /^it does not open/.test(one.bad ?? ''))) { note(round, { bad: `the packages differ in what can't be read: ${JSON.stringify(mine.unreadable)} and ${JSON.stringify(other.unreadable)}` }, detail); return false; }
  const [a, b] = [mine, other].map(one => (one.bad || one.failed ? 'not' : 'right'));
  if (a === 'not' && b === 'right') { note(round, { bad: `only this build fails: ${mine.bad ?? mine.failed}` }, detail); return false; }
  if (b === 'not' && a === 'right') { note(round, { bad: `only the other package fails: ${other.bad ?? other.failed}` }, detail); return false; }
  count(round, a === 'not' ? 'both packages refuse' : mine.match === other.match ? 'both packages show the same' : 'the other package shows another allowed moment');
  return true;
}
const linesOf = acks => (existsSync(acks) ? readFileSync(acks, 'utf8').split('\n').filter(Boolean) : []);
/** Whether a log ends in a record that was never finished and passes for a whole, empty one, since zeros came back for its rest. Its type, or null. */
function halfAtEnd(log) {
  let last = null;
  for (let at = 0; at + 40 <= log.length && log.toString('latin1', at, at + 4) === 'REC\0';) {
    const named = at + 40 + log.readUInt16LE(at + 38);
    if (named + 5 > log.length) break;
    let end = named + 5 + log.readUInt32LE(named + 1);
    for (let list = 0; list < 2 && end + 2 <= log.length; list++) end += 2 + 8 * log.readUInt16LE(end);
    if (end + 4 > log.length) break;
    last = { at, named, end: end + 4 };
    at = end + 4;
  }
  if (!last || log.subarray(last.named + 1, last.end).some(byte => byte)) return null;
  const type = log.toString('latin1', last.at + 40, last.named).replace(/\0+$/, '');
  return log[last.named] < 2 ? type || 'no type' : null;
}
/** How many records are gone from what is left: of those that branches.bin counts (null without that file), and of those that somebody was told are saved. */
function lossOf(store, left, written, promised) {
  const count = counted(store), records = walk(written), of = some => goneOf(some, written, left).length;
  return { ahead: count && of(records.filter(one => one.sequence <= (count.get(one.branch)?.head ?? 0))), lost: of(records.filter(one => one.end <= promised)) };
}
let lookWrong = 0, looks = 0;
process.on('exit', () => { if (lookWrong) process.exitCode = 1; });
/** Is it right what the tool said before the first open, and does it raise no false alarm after it? */
function judge(looked, tool, store, { result, ahead, lost, maybe, never }, detail) {
  looks++;
  const refused = /^it does not open/.test(result.bad ?? ''), hole = refused && /with valid records after it/.test(result.bad);
  const truth = hole ? 'refused, whole records behind the damage' : lost ? 'promised records gone' : ahead ? 'records gone that branches.bin counts, before anybody was told that they are saved' : never ? 'never saved, nothing gone' : 'nothing gone';
  const right = !looked.changed && (hole || never ? looked.says === 2 : lost || ahead ? (looked.says === 1 && counts(looked, ahead, maybe) !== 'wrong' && ahead >= lost) || (maybe && looked.says === 2) : looked.says === 0 || (maybe && looked.says === 2));
  count('power', `THE LOOK, ${truth}: ${typeof looked.says === 'number' ? ANSWERS[looked.says] : looked.says}${right ? '' : '   <- WRONG'}`);
  if (!right) { lookWrong++; say(`THE LOOK IS WRONG: power ${detail}: ${truth}; ${lost} promised gone, ${ahead} counted ones gone${looked.changed ? '; IT CHANGED SOMETHING' : ''} | the tool: ${looked.text} | the build: ${result.bad?.slice(0, 160) ?? 'opens, all there'}`); }
  if (looked.says === 1) count('power', `THE LOOK, its number: ${counts(looked, ahead, maybe)}`);
  // In the very first moments there is no log yet, so there is nothing to look at a second time.
  if (refused || lost || ahead || !existsSync(join(store, 'records.log'))) return;
  const later = ask(tool, store), fine = later.says === 0 || (later.says === 2 && unclear(readFileSync(join(store, 'records.log'))));
  count('power', `THE LOOK after an open and a close, nothing gone: ${typeof later.says === 'number' ? ANSWERS[later.says] : later.says}${fine ? '' : '   <- WRONG'}`);
  if (!fine) { lookWrong++; say(`THE LOOK IS WRONG after an open: power ${detail}: ${later.text}`); }
}
/** Files that only describe the log. They are never synced, so anything may have happened to them, and it may cost time but no data. */
const INDEX = ['records.rows', 'records.idx'];
function spoilIndex(store, key) {
  if (rand('index', key) > 0.4) return null;
  const file = INDEX[Math.floor(rand('which', key) * 2)], path = join(store, file), size = statSync(path, { throwIfNoEntry: false })?.size;
  if (!size) return null;
  const how = ['gone', 'cut', 'zeros', 'one byte', 'longer'][Math.floor(rand('index how', key) * 5)], at = Math.floor(rand('index at', key) * size);
  if (how === 'gone') unlinkSync(path); else if (how === 'cut') truncateSync(path, at); else if (how === 'longer') appendFileSync(path, createHash('sha256').update(key).digest()); else {
    const open = openSync(path, 'r+'), bytes = Buffer.alloc(how === 'zeros' ? Math.min(4096, size - at) : 1);
    if (how === 'one byte') { readSync(open, bytes, 0, 1, at); bytes[0] ^= 0x10; }
    writeSync(open, bytes, 0, bytes.length, at);
    closeSync(open);
  }
  return `${file} ${how}`;
}
/** Cut or spoil what files gained since the last sync, when nothing else changed since. Says what it did. */
function spoilTail(store, said, key) {
  if (!said.files) return null;
  const now = Object.fromEntries(readdirSync(store).filter(name => !INDEX.includes(name)).map(name => [name, statSync(join(store, name))]).filter(([, one]) => one.isFile()).map(([name, one]) => [name, [one.ino, one.size]]));
  let grown = Object.entries(now).filter(([name, [ino, size]]) => said.files[name]?.[0] === ino && size > said.files[name][1]);
  // A line goes into the journal once the log is synced, so with a new line the log's end is safe and only that line can be torn.
  if (grown.some(([name]) => name === 'state.journal')) grown = grown.filter(([name]) => name === 'state.journal');
  const other = Object.entries(now).some(([name, [ino, size]]) => said.files[name] && (said.files[name][0] !== ino || size < said.files[name][1])) || Object.keys(now).some(name => !said.files[name]);
  if (other || !grown.length) return null;
  // The end is missing, never got its bytes, or got wrong ones. A hole is another case: wrong bytes with whole records after
  // them. A store may refuse that with a clear sentence, but not read it wrongly, so it is counted apart.
  let how = ['cut', 'zeros', 'noise', 'hole'][Math.floor(rand('how', key) * 4)];
  if (how === 'hole' && !grown.some(([name, [, size]]) => size - said.files[name][1] > 4000)) how = 'cut';
  for (const [name, [, size]] of grown) {
    const path = join(store, name), from = said.files[name][1];
    const point = from + Math.floor(rand('point', key, name) * (how === 'hole' ? Math.max(1, size - from - 3000) : size - from));
    if (how === 'cut') { truncateSync(path, point); continue; }
    const file = openSync(path, 'r+');
    const length = how === 'hole' ? Math.min(size - point, 512) : size - point;
    const bytes = Buffer.alloc(length);
    if (how !== 'zeros') for (let i = 0; i < length; i += 32) createHash('sha256').update(`${key}/${name}/${i}`).digest().copy(bytes, i);
    writeSync(file, bytes, 0, length, point);
    closeSync(file);
  }
  return how;
}

async function kills() {
  const total = Number(o.kills), rounds = o.rounds.split(','), alone = rounds.length === 1;
  const plain = { module: BUILD, broken: o.broken === 'late' ? 'late' : undefined };
  // How long a whole life takes, so that the kills fall all over it.
  const first = { store: join(DIR, 'first'), acks: join(DIR, 'first-acks'), config: tiny(1) };
  const whole = await killed('write', { ...plain, ...first }, null);
  if (whole.code !== 0) { say(`a life that nobody kills FAILED: ${whole.signal ?? whole.code} ${whole.err.slice(0, 600)}`); process.exitCode = 1; return; }
  const seen = await step('check', { module: BUILD, ...first });
  say(`=== ${o.name}, kills, bodies ${o.body}${o.broken ? `, BROKEN on purpose: ${o.broken}` : ''}. One life: ${linesOf(first.acks).filter(line => line.startsWith('b')).length} writes in ${Math.round(whole.took)} ms, store ${mb(sizeOf(first.store))}; unharmed it reads ${seen.bad ?? seen.failed ?? 'right'}`);
  if (seen.bad || seen.failed) { process.exitCode = 1; return; }
  const LIFE = whole.took;
  const openTime = (await killed('open-close', { module: BUILD, store: first.store }, null)).took;

  /** One store that gets killed again and again until its life is over. */
  async function chain(seed, room, round, stop) {
    const store = join(room, 'store'), acks = join(room, 'acks'), config = round === 'pieces' ? piecesLife(seed) : tiny(seed);
    let from = 0;
    for (let n = 0; n < 12 && left > 0; n++) {
      left--;
      const key = `${round}/${seed}/${n}`;
      const end = await stop({ ...plain, store, acks, config, from }, key, 1 - from / 1200);
      const said = acknowledged(linesOf(acks));
      const ended = end.signal !== 'SIGKILL' && end.code !== 137;
      if (ended && end.code !== 0) { note(round, { bad: `the writer stopped by itself: ${end.err.slice(0, 400)}` }, key); return; }
      let spoiled = null, shot = false;
      if (ended) count(round, 'ended before the kill'); else {
        (where[round] ??= {})[said.kind] = (where[round][said.kind] ?? 0) + 1;
        count(round, 'kills');
        lag(round, linesOf(acks), store);
        if (!o.broken && rand('spoil', key) < 0.35) { spoiled = spoilTail(store, said, key); if (spoiled) count(round, `then the end of the log ${spoiled}`); const index = spoilIndex(store, key); if (index) count(round, `then ${index}`); }
      }
      if (round === 'open' && existsSync(store)) for (let again = 0; again < 3; again++) {
        const opening = await killed('open-close', { module: BUILD, store }, rand('open', key, again) * openTime * 1.2);
        if (opening.signal === 'SIGKILL') { count(round, 'kills while opening'); shot = true; }
      }
      if (!existsSync(store)) { count(round, 'nothing there yet'); return; }
      const twin = join(room, 'beside'), asLeft = join(room, 'as-left'), heard = join(room, 'acks-as-left');
      if (o.keep) { copy(store, asLeft); copyFileSync(acks, heard); }
      if (BESIDE) copy(store, twin);
      const [result, other] = await Promise.all([step('check', { module: BUILD, store, acks, config }), BESIDE ? step('check', { module: BESIDE, store: twin, acks, config }) : null]);
      wipe(twin);
      const detail = `${key} (killed in ${said.kind}${spoiled ? `, end ${spoiled}` : ''}${shot ? ', and while opening' : ''})`;
      if (o.keep) {
        const sides = [[BUILD, o.name, result], ...(BESIDE ? [[BESIDE, 'the other package', other]] : [])];
        for (const [, name, one] of sides) if (one.early) say(`${detail}, ${name}: the answer came after the process had ended. The test used to call this red ("${one.early}"). The answer itself: ${one.bad ?? one.failed ?? 'right'}`);
        if (sides.some(([, , one]) => one.early || ((one.bad || one.failed) && spoiled !== 'hole'))) {
          for (const [build, name] of sides) {
            const again = [];
            for (let time = 0; time < 5; time++) { const once = join(room, 'again'); copy(asLeft, once); const one = await step('check', { module: build, store: once, acks: heard, config }); again.push(one.bad ?? one.failed ?? 'right'); wipe(once); }
            say(`${key}, the store as it lay after the kill, read five more times by ${name}: ${again.join(' | ')}`);
          }
          const to = join(o.keep, `${o.name}-${key.replaceAll('/', '-')}-${rooms}`);
          mkdirSync(to, { recursive: true });
          cpSync(asLeft, join(to, 'store'), { recursive: true }); writeFileSync(join(to, 'readers.json'), JSON.stringify(sides.map(([, name, one]) => ({ name, ...one })))); copyFileSync(heard, join(to, 'acks')); writeFileSync(join(to, 'config.json'), JSON.stringify(config));
          say(`${key}: kept as ${to}`);
        }
        wipe(asLeft);
      }
      if (!compare(round, result, other, detail)) return;
      if (spoiled === 'hole') {
        const refuses = result.bad?.startsWith('it does not open');
        count(round, refuses ? 'after a hole it refuses to open' : 'after a hole it opens');
        if (refuses) return;
      }
      if (!note(round, result, detail)) return;
      if (ended) return;
      appendFileSync(acks, `r ${result.match}\n`);
      from = result.match + 1;
    }
  }
  let left = 0, seed = 10, rooms = 0;
  const crew = async (many, round, stop) => {
    // `--lives write/53,open/35` runs these lives again, each `--times` times: the same writes and the same moments for the kill, as far as time repeats itself.
    const again = o.lives?.split(',').filter(one => one.startsWith(`${round}/`)).flatMap(one => Array(Number(o.times)).fill(Number(one.split('/')[1])));
    left = again ? again.length * 12 : many;
    const started = performance.now();
    await Promise.all(Array.from({ length: Number(o.workers) }, async () => {
      while (left > 0 && bad.length < 40 && again?.length !== 0) { const own = again ? again.shift() : seed++; const room = join(DIR, `room-${rooms++}`); mkdirSync(room); await chain(own, room, round, stop); wipe(room); }
    }));
    say(`${round}: ${Object.entries(tally[round] ?? {}).map(([name, n]) => `${name} ${n}`).join(', ')}. Killed in: ${Object.entries(where[round] ?? {}).sort((a, b) => b[1] - a[1]).map(([name, n]) => `${name} ${n}`).join(', ')}.${lagText(round)} ${Math.round((performance.now() - started) / 1000)} s`);
  };
  const byTime = (params, key, rest) => killed('write', params, rand('when', key) * LIFE * Math.max(0.15, rest) * 1.15);
  if (rounds.includes('write')) await crew(Math.round(total * (alone ? 1 : 0.6)), 'write', byTime);
  if (rounds.includes('open')) await crew(Math.round(total * (alone ? 1 : 0.1)), 'open', byTime);
  if (rounds.includes('steps') || rounds.includes('pieces')) {
    // The process ends exactly as it asks the system for its n-th rename, sync, file or write: between two pieces, between
    // the last piece and the list that names them, between a save and its rename.
    const SETS = [['rename', 'rename,renameat,renameat2'], ['sync', 'fsync,fdatasync'], ['file', 'openat'], ['write', 'write,pwrite64,writev']];
    const most = {}, pieces = rounds.includes('pieces');
    for (const [name, calls] of SETS) {
      const record = join(DIR, `count-${name}`);
      const store = join(DIR, `count-store-${name}`);
      const one = await killed('write', { ...plain, store, acks: join(DIR, `count-acks-${name}`), config: pieces ? piecesLife(2) : tiny(2), from: 0 }, null, ['strace', '-f', '-qq', '-o', record, '-e', `trace=${calls}`]);
      if (one.code !== 0) { say(`steps: strace FAILED: ${one.err.slice(0, 300)}`); process.exitCode = 1; return; }
      const per = {};
      for (const line of readFileSync(record, 'utf8').split('\n')) { const thread = line.split(' ')[0]; if (thread) per[thread] = (per[thread] ?? 0) + 1; }
      most[name] = Object.values(per).sort((a, b) => b - a)[0];
      wipe(store);
    }
    say(`${pieces ? 'pieces' : 'steps'}: calls of the busiest thread in one life: ${JSON.stringify(most)}`);
    const weights = ['rename', 'rename', 'sync', 'sync', 'file', 'write'];
    await crew(Math.round(total * (alone ? 1 : 0.2)), pieces ? 'pieces' : 'steps', (params, key) => {
      const [name, calls] = SETS.find(([one]) => one === weights[Math.floor(rand('set', key) * weights.length)]);
      const n = 1 + Math.floor(rand('n', key) * most[name]);
      return killed('write', params, null, ['strace', '-f', '-qq', '-o', '/dev/null', '-e', `trace=${calls}`, '-e', `inject=${calls}:signal=SIGKILL:when=${n}`]);
    });
  }
  if (rounds.includes('power')) await power(Math.round(total * (alone ? 1 : 0.1)), plain);
  if (rounds.includes('convert')) await conversions(Math.round(total * (alone ? 1 : 0.1)));
  say(`answers: ${answers.all}, of these ${answers.late} had not arrived in full when the reading process ended. ${answers.came.slice(0, 12).join(' | ')}`);
  const lost = Object.values(tally).reduce((sum, one) => sum + (one.BAD ?? 0), 0);
  if (missed) { say(`the check MISSED ${missed} images in which promised bytes were gone`); }
  if (lost) say(`of the ${lost} BAD, ${silent} opened, and something synced was missing or wrong; the others refuse to open`);
  // Leaving out the syncs of the log alone has one meaning: a promised write is missing in a store that opens. Any other red proves nothing here.
  if (o.broken === 'lonelog') {
    const could = Object.keys(rested).filter(kind => rested[kind]), good = could.length > 0 && could.every(kind => (o.refuses && kind === 'message' ? !proven.silent && proven.refused : proven[kind])) && !missed;
    say(`the log alone held a promised message in ${rested.message} images and a promised journal entry in ${rested.entry}${could.length === 2 || !o.journal ? '' : ', so only one kind can go missing this way in this build'}`);
    say(good ? `CONTROL as it should be: in a store that opens, a promised message was missing ${proven.message} times and a promised journal entry ${proven.entry} times, and the check noticed every loss` : `CONTROL FAILED: noticed a missing message ${proven.message} times, a missing journal entry ${proven.entry} times, and missed ${missed} losses`);
    process.exitCode = good ? 0 : 1;
    return;
  }
  if (o.broken) { say(lost ? `CONTROL as it should be: the broken build was caught ${lost} times` : 'CONTROL FAILED: the broken build was not caught, so the rounds above prove nothing'); process.exitCode = lost && !missed && !(o.refuses && proven.silent) ? 0 : 1; }
  else { say(lost ? `K: ${lost} BAD` : tooFew.length ? 'K: NO RESULT, too little was checked' : 'K: always opened, nothing synced was missing'); if (lost || missed) process.exitCode = 1; }
  for (const one of tooFew) say(`TOO FEW CASES, ${one}`);
  if (tooFew.length) process.exitCode = 1;
}

/** A power loss keeps what was synced and any part of the rest. The images come from a recording of the writer's calls. */
async function power(images, plain) {
  const lives = Math.max(1, Math.ceil(images / 60));
  for (let n = Number(o.first); n < Number(o.first) + lives; n++) {
    const config = tiny(900 + n, { turns: 10, days: 60, ...(o.body === 'chunked' && { bodyBytes: 80_000 }) });
    const store = join(DIR, `power-${n}`), acks = join(DIR, `power-acks-${n}`), record = join(DIR, `power-record-${n}`);
    const preload = o.broken?.endsWith('sync') ? ['-E', `LD_PRELOAD=${process.env.NOSYNC}`, ...(o.broken === 'nologsync' ? ['-E', 'NOSYNC_FILE=records.log'] : [])] : [];
    const one = await killed('write', { ...plain, store, acks, config }, null, ['strace', '-f', '-y', '-xx', '-s', '8388608', '-o', record, '-e', `trace=${CALLS}`, ...preload]);
    if (one.code !== 0) { say(`power: the recorded life FAILED: ${one.err.slice(0, 400)}`); process.exitCode = 1; return; }
    let calls = parse(readFileSync(record, 'latin1'));
    const syncs = loneLogSyncs(calls, acks);
    if (o.broken === 'lonelog') { calls = syncs.less; say(`life ${n}: ${syncs.gone} of ${syncs.all} syncs of the log left out, those without a state file beside them`); }
    say(`life ${n}: syncs of the log by who waits for them, [with the state files, the log alone]: ${JSON.stringify(syncs.who)}. Told "saved" ${syncs.lone.length} times, ${syncs.lone.filter(Boolean).length} of them by the log alone`);
    let last = 0, told = 0, open = false;
    const exposed = [];
    const lines = [], points = [];
    // The stretch that matters: somebody was told "saved", the log alone holds it, and nothing has synced the log since.
    const look = { root: store, acks, line: line => { if (line.startsWith('s ')) open = syncs.lone[told++]; }, at: (_, i, name, on) => { last = i; if (['fsync', 'fdatasync'].includes(name) && on.endsWith('/records.log')) open = false; if (open) exposed.push(i); } };
    try { follow(calls, look); } catch (error) { say(`power: NOT COVERED: ${error.message}`); return; }
    const many = Math.min(60, images - (n - Number(o.first)) * 60);
    say(`life ${n}: ${exposed.length} of ${last + 1} calls lie in the stretch in which only the log holds what was promised`);
    // As many again in that stretch, since chance alone seldom gets there. The first ones stay where they always were.
    const chosen = new Map([...(exposed.length ? Array.from({ length: many }, (_, j) => [exposed[Math.floor(rand('exposed', n, j) * exposed.length)], 60 + j]) : []), ...Array.from({ length: many }, (_, j) => [Math.floor(rand('image', n, j) * last), j])]);
    // What the last sync promised: the log up to here, byte for byte. It is read from the calls alone, so it checks the check as well.
    const logPath = join(store, 'records.log');
    let disk = null, promised = null, heardSyncs = 0;
    // What the log alone holds and somebody was told is saved: a message, a journal entry. A save of the state files ends that, and so do the operations that always save them.
    let written = new Set(), alone = new Set();
    const holds = line => {
      const [mark, , kind, state] = line.split(' ');
      if (mark === 'b' && kind === 'record') written.add('journal entry');
      if (mark === 'b' && kind === 'append' && state === 'messages') written.add('message');
      if ((mark === 's' && !promised.lone) || (mark === 'b' && ['register', 'fork', 'switch'].includes(kind))) { written = new Set(); alone = new Set(); }
      if (mark === 's' && promised.lone) alone = new Set([...alone, ...written]);
    };
    follow(calls, { root: store, acks, line: line => { lines.push(line); if (line.startsWith('s ')) promised = { bytes: disk.live.get(logPath).data, lone: syncs.lone[heardSyncs++] }; holds(line); }, at: (now, i) => {
      disk = now;
      if (!chosen.has(i)) return;
      const j = chosen.get(i), mode = Object.keys(MODES)[j % 4], to = join(DIR, `image-${n}-${j}`);
      writeImage(disk, store, to, mode, { next: () => Math.random(), int: most => Math.floor(rand('part', n, j, most) * most) });
      const left = existsSync(join(to, 'records.log')) ? readFileSync(join(to, 'records.log')) : Buffer.alloc(0);
      points.push({ to, mode, lines: lines.slice(), i, half: halfAtEnd(left), ...lossOf(to, left, disk.live.get(logPath)?.data ?? left, promised?.bytes.length ?? 0), unclear: unclear(left), alone: [...alone], lone: promised?.lone, gone: Boolean(promised) && !left.subarray(0, promised.bytes.length).equals(promised.bytes) });
    } });
    for (let from = 0; from < points.length; from += 4) await Promise.all(points.slice(from, from + 4).map(async ({ to, mode, lines: heard, i, half, ahead, lost: lostHere, unclear: maybe, alone, lone, gone }) => {
      count('power', 'images');
      if (existsSync(join(to, 'state.journal'))) count('power', 'with a state.journal');
      if (half) { count('power', 'the log ends in an unfinished record that passes for a whole one'); say(`ENDS UNFINISHED: life ${n}, call ${i}, unsynced part ${mode}, type ${half}`); }
      if (lone) count('power', 'cut after a promise that the log alone holds');
      for (const what of alone) { count('power', `the log alone holds a promised ${what}`); rested[what === 'message' ? 'message' : 'entry']++; }
      const asked = { config, acks: '', lines: heard, power: true }, detail = `life ${n}, call ${i}, unsynced part ${mode}`;
      const looked = o.look ? ask(o.look, to) : null;
      if (BESIDE) copy(to, `${to}-beside`);
      if (o.keep) copy(to, `${to}-as-left`);
      if (o.ends && mode === 'hole') copy(to, `${to}-ends`);
      const newer = kind(to);
      if (newer.some) count('power', newer.torn ? 'the log ends in the front of a record of the newer kind' : 'the log holds records of the newer kind');
      if (newer.some && !newer.named) note('power', { bad: 'a record of the newer kind, without the MANIFEST naming it' }, detail);
      const says = held(to);
      if (says) count('power', !says.whole ? 'what branches.bin says of the log is torn' : says.more ? 'branches.bin says that the log held more' : 'branches.bin says what the log holds');
      if (says?.more && !o.broken) note('power', { bad: `branches.bin says that the log holds ${says.records} records up to number ${says.newest}, and it doesn't` }, detail);
      const logThere = join(to, 'records.log'), logWas = existsSync(logThere) ? readFileSync(logThere) : null;
      const [result, other] = await Promise.all([step('check', { module: BUILD, store: to, ...asked }), BESIDE ? step('check', { module: BESIDE, store: `${to}-beside`, ...asked }) : null]);
      // A build may keep what is left of a promised record that is damaged. On any other image it has nothing to keep.
      const rest = existsSync(to) && readdirSync(to).some(name => name.startsWith('records.log.cut-'));
      // A build with the repair takes an empty front away when it opens the store. One that is still there is a fault.
      if (o.repairs) {
        const mended = o.repairs === 'other' ? `${to}-beside` : to, bad = (o.repairs === 'other' ? other : result)?.bad ?? '';
        const left = /^it does not open/.test(bad) || !existsSync(join(mended, 'records.log')) ? [] : walk(readFileSync(join(mended, 'records.log'))).filter(one => one.shell);
        if (half) count('power', `the empty front at the end is ${left.length ? 'STILL THERE' : /^it does not open/.test(bad) ? 'in a store that is refused' : 'gone'} after the repaired package opened it`);
        if (left.length) note('power', { bad: `an empty front is still in the log after the open, at byte ${left[0].at}` }, detail);
      }
      if (logWas && /^it does not open/.test(result.bad ?? '')) {
        const same = readFileSync(logThere).equals(logWas);
        count('power', `the refused open leaves the log ${same ? 'as it was' : 'CHANGED'}`);
        if (!same && o.untouched) note('power', { bad: `the open refuses, and cut the log from ${logWas.length} to ${readFileSync(logThere).length} bytes` }, detail);
      }
      const lookWas = lookWrong;
      if (looked) judge(looked, o.look, to, { result, ahead, lost: lostHere, maybe, never: ahead === null }, detail);
      wipe(to);
      wipe(`${to}-beside`);
      if (o.keep) {
        if ((lookWrong > lookWas && lookWrong <= 3) || (!o.broken && [result, other].some(one => one && (one.early || (one.unreadable && halfRecords < 3) || ((one.bad || one.failed) && !(mode === 'hole' && one.bad?.startsWith('it does not open'))))))) {
          const at = join(o.keep, `${o.name}-power-${n}-${i}`);
          mkdirSync(at, { recursive: true });
          cpSync(`${to}-as-left`, join(at, 'store'), { recursive: true }); writeFileSync(join(at, 'readers.json'), JSON.stringify({ result, other, heard, config }));
          say(`${detail}: kept as ${at}`);
        }
        wipe(`${to}-as-left`);
      }
      if (!gone && result.behind) { count('power', 'the promised bytes are there, but the newest record number is below the promised one'); say(`A LOWER NUMBER without a loss: power ${detail}: ${result.behind}`); }
      if (gone) {
        const refuses = /^it does not open/.test(result.bad ?? ''), noticed = refuses || result.bad || result.failed;
        count('power', `PROMISED BYTES GONE from the log${lone ? ' after a sync of the log alone' : ''}: ${refuses ? 'it refuses to open' : noticed ? 'it opens, and the check noticed' : 'it opens, and the check MISSED it'}`);
        // The two promises a host relies on: a message, which is a state change, and a journal entry, which no state shows.
        const message = /^it shows no moment.*messages on /.test(result.bad ?? ''), entry = Boolean(result.entriesGone);
        if (refuses) proven.refused = (proven.refused ?? 0) + 1;
        if (o.refuses && message) say(`SILENT: a promised message is gone, and the store opens: power ${detail}`);
        if (message) proven.silent = (proven.silent ?? 0) + 1;
        if (lone && message) proven.message++;
        if (lone && entry) proven.entry++;
        if (message || entry) count('power', `of the opened ones, missing: ${[message && 'a promised message', entry && 'a promised journal entry'].filter(Boolean).join(' and ')}${/every state is right$/.test(result.bad) ? ' alone' : ''}`);
        if (!refuses) count('power', result.behind ? 'of the opened ones, the newest record number is below the promised one' : 'of the opened ones, NO lower record number');
        if (!noticed) { missed++; say(`MISSED power ${detail}`); }
        count('power', `LOSS: ${refuses ? 'the open refuses' : `it opens, and before that branches.bin ${ahead ? 'shows' : 'does NOT show'} that something is gone`}`);
      }
      if (ahead && !gone) { count('power', 'branches.bin is ahead of the log, and the promised bytes are all there'); say(`AHEAD without a loss: power ${detail}, hole at the end or in it: ${mode}`); }
      if (result.tells) { count('power', `it says that something saved is missing, and promised bytes are ${gone ? 'gone' : 'NOT gone'}`); if (!gone) note('power', { bad: `it says that something saved is missing, and nothing is: ${result.tells}` }, detail); }
      if (rest) { count('power', `it keeps the rest of a damaged record, and promised bytes are ${gone ? 'gone' : 'NOT gone'}`); if (!gone) note('power', { bad: 'it keeps the rest of a record, and nothing promised is damaged' }, detail); }
      if (!result.tells && gone && !/^it does not open/.test(result.bad ?? '')) count('power', 'promised bytes are gone, it opens and says nothing');
      if (other) { const [here, there] = [result, other].map(one => !/^it does not open/.test(one.bad ?? '')); if (here !== there) { count('power', here ? 'opens here, refused by the other package' : 'refused here, opens in the other package'); say(`ONE OPENS, ONE REFUSES: power ${detail}: ${(here ? other : result).bad.slice(0, 200)}`); } }
      if (!compare('power', result, other, detail)) return;
      if (mode === 'hole' && result.bad?.startsWith('it does not open')) {
        count('power', 'a hole: it refuses to open');
        // Why it refuses, and whether everything promised is there once a copy of the log ends where the hole begins.
        const spot = /corrupt record at offset (\d+) with valid records after it/.exec(result.bad);
        count('power', spot ? 'a hole: whole records follow it' : 'a hole: it refuses for ANOTHER reason');
        if (!spot) say(`A HOLE, OTHER REASON: power ${detail}: ${result.bad.slice(0, 300)}`);
        if (o.ends && spot) {
          truncateSync(join(`${to}-ends`, 'records.log'), Number(spot[1]));
          const ended = await step('check', { module: BUILD, store: `${to}-ends`, ...asked });
          count('power', `a hole, the log ended there: ${ended.bad || ended.failed ? 'NOT right' : 'opens, and everything promised is there'}`);
          if (ended.bad || ended.failed) { note('power', { bad: `ended at the hole: ${ended.bad ?? ended.failed}` }, detail); }
        }
        wipe(`${to}-ends`);
        return;
      }
      wipe(`${to}-ends`);
      note('power', result, detail);
    }));
    wipe(record);
  }
  // A build that writes this note has to have been seen with one, or the check above looked at nothing.
  if (tally.power?.['what branches.bin says of the log is torn'] && !tally.power['branches.bin says what the log holds']) tooFew.push('power: what branches.bin says of the log was never readable');
  if (o.look) { say(looks < tally.power.images || !looks ? `THE LOOK HAS NO RESULT: asked for ${looks} of ${tally.power.images} images` : `THE LOOK: ${looks} images, ${lookWrong ? `WRONG ${lookWrong} times` : 'right every time'}`); if (lookWrong || looks < tally.power.images || !looks) lookWrong ||= 1; }
  // Two cuts may fall on the same call and count once.
  if (!((tally.power?.images ?? 0) >= images * 0.9)) { tooFew.push(`power: ${tally.power?.images ?? 0} images instead of at least ${images}`); }
  say(`power: ${Object.entries(tally.power ?? {}).map(([name, n]) => `${name} ${n}`).join(', ')}`);
}

/** An old store, whole or killed itself, is converted. The conversion is killed up to three times and then runs to its end. */
async function conversions(many) {
  if (!FROM) { say('convert: needs --from'); return; }
  const run = (store, after) => new Promise(resolve => {
    const [command, args] = convertCommand(store);
    const started = performance.now();
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'], detached: true });
    let err = '';
    child.stderr.on('data', part => { err += part; });
    const timer = after === null ? null : setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* it has ended */ } }, after);
    child.on('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal, err, took: performance.now() - started }); });
  });
  let done = 0, took = null;
  await Promise.all(Array.from({ length: Number(o.workers) }, async (_, worker) => {
    for (let n = 0; done < many; n++) {
      const key = `convert/${worker}/${n}`, room = join(DIR, `convert-${worker}-${n}`), store = join(room, 'store'), acks = join(room, 'acks'), config = tiny(5000 + worker * 1000 + n);
      mkdirSync(room);
      const made = await killed('write', { module: FROM, store, acks, config }, rand('old', key) < 0.3 ? null : LIFE_GUESS * (0.3 + rand('when', key)));
      if (made.signal !== 'SIGKILL' && made.code !== 0) { note('convert', { bad: `the old package stopped by itself: ${made.err.slice(0, 300)}` }, key); return; }
      if (!existsSync(join(store, 'MANIFEST'))) { wipe(room); continue; }
      took ??= await (async () => { copy(store, `${store}-try`); return (await run(`${store}-try`, null)).took; })();
      for (let again = 0; again < 3; again++) { const one = await run(store, rand('cut', key, again) * took * 1.1); if (one.signal === 'SIGKILL') { count('convert', 'kills'); done++; } }
      const end = await run(store, null);
      if (end.code !== 0) note('convert', { bad: `after the kills the conversion stops: ${end.err.slice(0, 400)}` }, key);
      else note('convert', await step('check', { module: BUILD, store, acks, config }), key);
      wipe(room);
    }
  }));
  say(`convert: ${Object.entries(tally.convert ?? {}).map(([name, n]) => `${name} ${n}`).join(', ')}`);
}
const LIFE_GUESS = 1500;

await { age, kills, damage }[what]();
wipe(join(DIR, 'store'));
