// Stop the converter at every point where it changes the disk, and look at what is left.
//   node convert.mjs --bin <folder with convert, aged, stopped> --images <images.mjs> --dir <folder> [--only kills,late,left,half,first,short,lost,beside,full,power] [--old <the same folder of an older build>] [--far <folder on another file system>] [--turns 40] [--full <mounted folder of a small file system>]
// A killed process leaves the same folder anywhere between two calls that change the disk. So one run is recorded, and then the
// converter is killed as it asks for each such call, by its name and its number: strace counts every name for itself.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { held, inOrder, kind, walk } from './truth.mjs';

const { values: o } = parseArgs({ options: { bin: { type: 'string' }, dir: { type: 'string' }, far: { type: 'string' }, full: { type: 'string' }, old: { type: 'string' }, images: { type: 'string' }, only: { type: 'string', default: 'kills,late,left,half,lost,beside,full,power' }, turns: { type: 'string', default: '40' }, workers: { type: 'string', default: '4' }, most: { type: 'string', default: '100000' } } });
if (!o.bin || !o.dir) throw new Error('say --bin and --dir');
mkdirSync(o.dir, { recursive: true });
const DIR = join(realpathSync(o.dir), `convert-${process.pid}`);
mkdirSync(DIR);
const FAR = o.far ? join(realpathSync(o.far), `convert-${process.pid}`) : null;
if (FAR) mkdirSync(FAR);
const say = text => console.log(`${new Date().toISOString().slice(11, 19)} ${text}`);
const wipe = path => { if (![DIR, FAR, o.full].some(root => root && path.startsWith(`${root}/`))) throw new Error(`not mine: ${path}`); rmSync(path, { recursive: true, force: true }); };
const sha = bytes => createHash('sha256').update(bytes).digest('hex').slice(0, 24);
const rand = (...key) => createHash('sha256').update(key.join('/')).digest().readUInt32LE(0) / 2 ** 32;
/** Runs a program to its end. The answer counts once its output has ended. */
const run = (command, args) => new Promise(resolve => {
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  for (const pipe of [child.stdout, child.stderr]) pipe.on('data', part => { out += part; });
  child.on('close', (code, signal) => resolve({ code, signal, out: out.trim(), killed: signal === 'SIGKILL' || code === 137 }));
});
const only = o.only.split(',');
const bin = name => join(realpathSync(o.bin), name);
const convert = form => (form === 'whole' ? ['whole'] : ['patches', '2', '256']);
const CHANGES = 'openat,creat,write,pwrite64,writev,pwritev,pwritev2,ftruncate,fallocate,fsync,fdatasync,sync_file_range,rename,renameat,renameat2,unlink,unlinkat,mkdir,mkdirat,link,linkat,symlinkat,copy_file_range,sendfile,utimensat,fchmod,flock';
const stopped = ([name, n], command, args) => run('strace', ['-f', '-qq', '-o', '/dev/null', '-e', `trace=${name}`, '-e', `inject=${name}:signal=SIGKILL:when=${n}`, command, ...args]);

/** Every file under a store, by a digest. LOCK says nothing, so only its size counts. */
/** Every file of a folder. A converted store may hold its branches in another order than the next one, so with `loose` only what branches.bin says counts. */
const content = (name, data, loose) => { if (loose && name === 'branches.bin') try { return sha(inOrder(data)); } catch { return `unreadable ${sha(data)}`; } return sha(data); };
const files = (root, loose = false) => Object.fromEntries(readdirSync(root, { recursive: true }).map(name => join(root, name)).filter(path => statSync(path).isFile()).sort().map(path => [relative(root, path), relative(root, path) === 'LOCK' ? `${statSync(path).size} bytes` : content(relative(root, path), readFileSync(path), loose)]));
const differs = (one, other, less = ['LOCK']) => [...new Set([...Object.keys(one), ...Object.keys(other)])].filter(name => !less.includes(name) && one[name] !== other[name]);
const tally = {}, bad = [];
const count = (what, n = 1) => { tally[what] = (tally[what] ?? 0) + n; };
const wrong = text => { count('BAD'); bad.push(text); if (bad.length <= 15) say(`BAD ${text}`.slice(0, 700)); };

/** What a stopped converter left. It is a whole store, or nothing opens it. `open` and `create` get a copy each, since they may write. */
async function look(to, whole, where) {
  let opens = false;
  for (const how of ['open', 'create']) {
    if (!existsSync(to)) { count('no folder yet'); break; }
    const copy = `${to}-${how}`;
    cpSync(to, copy, { recursive: true });
    const before = files(copy, true), held = Object.keys(before).reduce((sum, name) => sum + statSync(join(copy, name)).size, 0), got = await run(bin('stopped'), [how, copy]);
    if (got.code === 0) {
      const empty = !readdirSync(copy, { recursive: true }).length || held === 0;
      const missing = differs(before, whole.files, ['LOCK', 'state.bin', 'state-indexes.bin']);
      if (empty && how === 'create') count(`create makes a new, empty store in it (it held ${Object.keys(before).join(' and ') || 'nothing'}, empty)`);
      else if (missing.length) wrong(`${where}: ${how} takes it for a store, but it isn't whole: ${missing.slice(0, 4).join(', ')}. It held ${Object.keys(before).slice(0, 6).join(', ')}`);
      else {
        opens = true;
        const read = await reads(copy);
        if (read !== whole.values) wrong(`${where}: ${how} opens it, and it reads otherwise: ${read.slice(0, 300)}`); else count(`${how}: whole`);
      }
    } else if (got.code === 3) count(`${how} refuses: ${got.out.replace(/\/\S+/g, 'PATH').slice(0, 90)}`);
    else wrong(`${where}: ${how} ends with ${got.signal ?? got.code}: ${got.out.slice(0, 200)}`);
    wipe(copy);
  }
  return opens;
}
/** Every state at every moment, the states that ended as well, and every plain record. */
async function reads(path) {
  const all = [];
  for (const [program, ...args] of [['aged', 'values', path, '0'], ['aged', 'values', path, '0', 'job/1/notes', 'job/1/log', 'job/2/notes'], ['stopped', 'records', path]]) {
    const one = await run(bin(program), args);
    all.push(one.code === 0 ? hash(one.out) : `${program} ${args[0]} FAILS: ${one.out.slice(0, 250)}`);
  }
  return all.join(' ');
}
const hash = text => /[0-9a-f]{32,}/.exec(text)?.[0] ?? text;

/** The end of every case: the same command finishes, the log is the one of a run nobody stopped, all is there, and the source is as it was. */
async function finish(from, to, form, whole, source, where, opens) {
  const again = await run(bin('convert'), [...convert(form), from, to]);
  if (again.code !== 0 && !(opens && /is a store already/.test(again.out))) { wrong(`${where}: the same command again fails: ${again.out.split('\n').slice(-3).join(' ').slice(0, 350)}`); return; }
  count(again.code === 0 ? 'the next run finished it' : 'it was whole already');
  const now = files(to, true), other = differs(now, whole.files, ['LOCK', 'state.bin']);
  if (Object.keys(now).some(name => name.endsWith('.part'))) wrong(`${where}: finished, and a .part file is left`);
  if (other.length) wrong(`${where}: finished, but other than a run nobody stopped: ${other.slice(0, 5).join(', ')}`);
  if (now['state.bin'] !== whole.files['state.bin']) count('state.bin in other bytes, so its values were read');
  if (now['state.bin'] !== whole.files['state.bin'] || rand('read', where) < 0.05) {
    const read = await reads(to);
    if (read !== whole.values) wrong(`${where}: a value reads otherwise: ${read.slice(0, 300)}`);
  }
  const moved = differs(files(from), source);
  if (moved.length) wrong(`${where}: the source changed: ${moved.join(', ')}`);
  if (![undefined, '0 bytes'].includes(files(from).LOCK)) wrong(`${where}: the source's LOCK isn't empty`);
}

/** The calls of one whole run that change the disk, each as [name, number of that name]. */
async function points(command, args) {
  const record = join(DIR, `record-${rooms++}`);
  const one = await run('strace', ['-f', '-qq', '-o', record, '-e', `trace=${CHANGES}`, command, ...args]);
  if (one.code !== 0) throw new Error(`the recorded run failed: ${one.out.slice(-500)}`);
  const seen = {}, all = [];
  for (const line of readFileSync(record, 'latin1').split('\n')) {
    const name = /^\d+\s+(\w+)\(/.exec(line)?.[1];
    if (!name) continue;
    seen[name] = (seen[name] ?? 0) + 1;
    if (name !== 'openat' || line.includes('O_CREAT')) all.push([name, seen[name]]);
  }
  return all;
}
let rooms = 0;
const each = async (list, work) => { let next = 0; await Promise.all(Array.from({ length: Number(o.workers) }, async () => { while (next < list.length && bad.length < 60) { const n = next++, room = join(DIR, `room-${rooms++}`); mkdirSync(room); await work(list[n], n, room); wipe(room); } })); };
const report = name => { if (!Object.keys(tally).length) wrong(`${name}: NOTHING was checked`); say(`${name}: ${Object.entries(tally).map(([what, n]) => `${what} ${n}`).join('; ')}`); for (const key of Object.keys(tally)) delete tally[key]; };

process.on('SIGTERM', () => { wrong('the time limit came first, so this is only what was checked until then'); report('stopped early'); process.exit(1); });

/** A made-up store: aged writes the states, and the blobs are files of the shapes that matter: empty, small, large, many. */
async function make() {
  const store = join(DIR, 'store');
  const wrote = await run(bin('aged'), ['write', store, o.turns, 'whole']);
  if (wrote.code !== 0) throw new Error(`aged failed: ${wrote.out.slice(0, 600)}`);
  for (const [program, ...args] of [['stopped', 'mix', store, o.turns], ...(existsSync(bin('ending')) ? [['ending', store]] : [])]) {
    const one = await run(bin(program), args);
    if (one.code !== 0) throw new Error(`${program} failed: ${one.out.slice(0, 600)}`);
    if (program === 'ending') say(`states that ended: ${one.out}`);
  }
  for (const size of [0, 1, 5000, 5000, 70_000, 70_000, 3_000_000, 200, 300, 400]) {
    const bytes = Buffer.alloc(size);
    for (let at = 0; at < size; at += 32) createHash('sha256').update(`blob/${size}/${rooms}/${at}`).digest().copy(bytes, at);
    rooms++;
    const name = createHash('sha256').update(bytes).digest('hex');
    mkdirSync(join(store, 'blobs', name.slice(0, 2)), { recursive: true });
    writeFileSync(join(store, 'blobs', name.slice(0, 2), name.slice(2)), bytes);
  }
  return store;
}

async function direction(form, store, far) {
  const name = `${form}${far ? ', on two file systems' : ''}`;
  const target = room => (far ? join(FAR, relative(DIR, room).replaceAll('/', '-')) : join(room, 'to'));
  const own = async room => { const from = join(room, 'from'); cpSync(store, from, { recursive: true }); return from; };
  const source = files(store);
  const reference = join(DIR, `reference-${form}-${far ? 'far' : 'near'}`), to = far ? join(FAR, `reference-${form}`) : reference;
  if (!existsSync(to)) { const one = await run(bin('convert'), [...convert(form), store, to]); if (one.code !== 0) throw new Error(`the run nobody stops failed: ${one.out.slice(-600)}`); say(`${name}: ${one.out.slice(0, 500)}`); }
  const whole = { files: files(to, true) };
  // Records whose checksum covers the header too need the MANIFEST to name them, or a release would cut them off.
  const log = readFileSync(join(to, 'records.log')), records = walk(log), sealed = records.filter(record => record.sealed).length, manifest = readFileSync(join(to, 'MANIFEST'));
  const named = manifest.length >= 13 && manifest[4] === 2 && Boolean(manifest.readBigUInt64LE(5) & 32n);
  say(`${name}: ${records.length} records, ${sealed} of them with a checksum over the header too, and the MANIFEST ${named ? 'names' : "doesn't name"} that`);
  if ((records.at(-1)?.end ?? 0) !== log.length) wrong(`${name}: nobody stopped it, and the log isn't whole after byte ${records.at(-1)?.end}`);
  if (sealed && !named) wrong(`${name}: records with a checksum over the header, and the MANIFEST doesn't name them`);
  if (named && sealed !== records.length) wrong(`${name}: only ${sealed} of ${records.length} records have the checksum over the header`);
  const reading = join(DIR, `reading-${rooms++}`);
  cpSync(to, reading, { recursive: true });
  whole.values = await reads(reading);
  const before = join(DIR, `reading-${rooms++}`);
  cpSync(store, before, { recursive: true });
  if (whole.values !== await reads(before)) wrong(`${name}: nobody stopped it, and values read otherwise`);
  if (Object.keys(source).filter(one => one.startsWith('blobs/')).some(one => source[one] !== whole.files[one])) wrong(`${name}: nobody stopped it, and blobs are missing`);

  const traced = join(DIR, `traced-${rooms++}`), tracedTo = far ? join(FAR, `traced-${rooms}`) : `${traced}-to`;
  cpSync(store, traced, { recursive: true });
  let all = await points(bin('convert'), [...convert(form), traced, tracedTo]);
  const names = {};
  for (const [call] of all) names[call] = (names[call] ?? 0) + 1;
  say(`${name}: ${all.length} calls that change the disk: ${JSON.stringify(names)}`);
  if (all.length > Number(o.most)) { const step = all.length / Number(o.most); all = Array.from({ length: Number(o.most) }, (_, n) => all[Math.floor(n * step)]); say(`only ${all.length} of them`); }

  if (!only.includes('kills')) return to;
  await each(all, async (point, n, room) => {
    const from = await own(room), to = target(room), where = `${name}, killed at ${point.join(' ')} (${n + 1} of ${all.length})`;
    const one = await stopped(point, bin('convert'), [...convert(form), from, to]);
    if (!one.killed) { count('ended before the kill'); if (one.code !== 0) wrong(`${where}: it failed by itself: ${one.out.slice(0, 300)}`); } else count('kills');
    const opens = await look(to, whole, where);
    // Every fourth time the second run is killed as well, somewhere.
    if (n % 4 === 0 && !opens) { const second = await stopped(all[Math.floor(rand('second', form, far, n) * all.length)], bin('convert'), [...convert(form), from, to]); if (second.killed) count('killed a second time'); await finish(from, to, form, whole, source, `${where} and again`, await look(to, whole, `${where} and again`)); }
    else if (n % 4 === 1 && !opens && existsSync(to) && readdirSync(to).length) {
      // The other form may refuse. Then it may have cut a torn last record off the log, as every open does, and leaves all else as it is. If it takes the folder, every value has to be right.
      const log = join(to, 'records.log'), before = existsSync(log) ? readFileSync(log) : null, held = files(to), got = await run(bin('convert'), [...convert(form === 'whole' ? 'patches' : 'whole'), from, to]);
      if (got.code === 0) { count('the other form takes the folder'); const read = await reads(to); if (read !== whole.values) wrong(`${where}: the other form finished it, and a value reads otherwise: ${read.slice(0, 300)}`); }
      else {
        count(`the other form refuses: ${got.out.split('\n').at(-1).replace(/\/\S+/g, 'PATH').replace(/\d+/g, 'N').slice(0, 130)}`);
        const front = before && before.subarray(0, walk(before).at(-1)?.end ?? 0), cut = front && front.length < before.length && existsSync(log) && readFileSync(log).equals(front);
        if (cut) count('and it cut a torn last record off');
        const moved = differs(files(to), held, cut ? ['LOCK', 'records.log'] : ['LOCK']);
        if (moved.length) wrong(`${where}: the other form refuses, and the folder changed: ${moved.slice(0, 5).join(', ')}`);
        await finish(from, to, form, whole, source, where, opens);
      }
    } else await finish(from, to, form, whole, source, where, opens);
    if (far) wipe(to);
  });
  report(`${name}, every point`);

  // Two at once into one folder, from two copies of the source, and from the same one.
  await each(Array.from({ length: 40 }), async (_, n, room) => {
    const [one, two] = [await own(room), n % 2 ? join(room, 'from') : join(room, 'other')];
    if (!(n % 2)) cpSync(store, two, { recursive: true });
    const to = target(room), later = new Promise(done => setTimeout(done, rand('later', n) * 60));
    const got = await Promise.all([run(bin('convert'), [...convert(form), one, to]), later.then(() => run(bin('convert'), [...convert(form), two, to]))]);
    const done = got.filter(each => each.code === 0).length;
    count(`${done} of two finished`);
    for (const each of got) if (each.code !== 0) count(`the other says: ${(/(?:Err|error|Locked|locked|store already)[^\n]*/.exec(each.out)?.[0] ?? each.out).replace(/\/\S+/g, 'PATH').slice(0, 110)}`);
    await finish(one, to, form, whole, source, `${name}, two at once, ${n}`, await look(to, whole, `${name}, two at once, ${n}`));
    if (far) wipe(to);
  });
  report(`${name}, two at once`);
  return to;
}

/** The first pass beside a writer: it is killed, the writer goes on, more passes follow, and then the conversion. */
async function beside(form, store) {
  const probe = join(DIR, `probe-${rooms++}`);
  cpSync(store, probe, { recursive: true });
  const all = await points(bin('stopped'), ['copy', form, probe, `${probe}-to`]);
  await each(Array.from({ length: 80 }), async (_, n, room) => {
    const from = join(room, 'from'), to = join(room, 'to'), where = `${form}, beside a writer, ${n}`;
    cpSync(store, from, { recursive: true });
    const writer = run(bin('stopped'), ['write', from, '700']);
    for (let pass = 0; pass < 3; pass++) {
      const one = rand('kill', n, pass) < 0.7 ? await stopped(all[Math.floor(rand('at', n, pass) * all.length)], bin('stopped'), ['copy', form, from, to]) : await run(bin('stopped'), ['copy', form, from, to]);
      count(one.killed ? 'first passes killed' : one.code === 0 ? 'first passes done' : 'first passes refused');
      if (!one.killed && one.code !== 0) wrong(`${where}: the first pass fails: ${one.out.slice(0, 300)}`);
      const early = `${to}-early`;
      if (existsSync(to)) { cpSync(to, early, { recursive: true }); if ((await run(bin('stopped'), ['open', early])).code === 0) wrong(`${where}: a first pass leaves something that opens`); wipe(early); }
    }
    const wrote = await writer;
    if (wrote.code !== 0) { wrong(`${where}: the writer failed: ${wrote.out.slice(0, 300)}`); return; }
    const source = files(from), plain = join(room, 'plain');
    const one = await run(bin('convert'), [...convert(form), from, plain]);
    if (one.code !== 0) { wrong(`${where}: the run nobody stops fails: ${one.out.slice(-300)}`); return; }
    const reading = join(room, 'reading');
    cpSync(plain, reading, { recursive: true });
    const whole = { files: files(plain, true), values: await reads(reading) };
    const last = await stopped(all[Math.floor(rand('last', n) * all.length)], bin('convert'), [...convert(form), from, to]);
    if (last.killed) count('and the conversion killed too');
    await finish(from, to, form, whole, source, where, await look(to, whole, where));
  });
  report(`${form}, beside a writer`);
}

/** The source is what a killed writer left, with a journal of its state file where the build keeps one: as it is, with a torn last line, or with a state file that belongs to another moment. */
async function left(form, store) {
  const traced = join(DIR, `left-${rooms++}`);
  cpSync(store, traced, { recursive: true });
  const all = await points(bin('convert'), [...convert(form), traced, `${traced}-to`]);
  await each(Array.from({ length: 72 }), async (_, n, room) => {
    const from = join(room, 'from'), to = join(room, 'to'), seen = join(room, 'seen'), how = ['as it was left', 'torn', 'mixed', 'as it was left, and the conversion killed'][n % 4];
    const where = `${form}, a killed writer's store, ${how}, ${n}`, journal = join(from, 'state.journal');
    cpSync(store, from, { recursive: true });
    const writer = spawn(bin('stopped'), ['write', from, '20000', 'left'], { stdio: 'ignore' }), gone = new Promise(done => writer.on('exit', (_, signal) => done(signal)));
    await new Promise(done => setTimeout(done, 150 + rand('left', form, n) * 900));
    const early = join(room, 'early');
    if (how === 'mixed') { mkdirSync(early); for (const name of ['state.bin', 'state-indexes.bin', 'branches.bin']) if (existsSync(join(from, name))) cpSync(join(from, name), join(early, name)); await new Promise(done => setTimeout(done, 700)); }
    writer.kill('SIGKILL');
    if (await gone !== 'SIGKILL') { wrong(`${where}: the writer ended by itself`); return; }
    const kept = existsSync(journal);
    count(kept ? `${how}: with a state.journal` : `${how}: without a state.journal`);
    if (how === 'torn' && kept) { const { size } = statSync(journal); truncateSync(journal, Math.max(0, size - 1 - Math.floor(rand('torn', form, n) * 40))); }
    if (how === 'mixed') cpSync(join(early, 'state.bin'), join(from, 'state.bin'));
    const source = files(from);
    cpSync(from, seen, { recursive: true });
    const original = (await run(bin('stopped'), ['open', seen])).code === 0, reading = original ? await reads(seen) : '';
    if (how.endsWith('killed')) { const one = await stopped(all[Math.floor(rand('at', form, n) * all.length)], bin('convert'), [...convert(form), from, to]); if (one.killed) count('the conversion was killed'); }
    const got = await run(bin('convert'), [...convert(form), from, to]), whole = got.code === 0 || (how.endsWith('killed') && /is a store already/.test(got.out));
    if (existsSync(join(to, 'state.journal'))) wrong(`${where}: the new store has a state.journal before its first save`);
    if (existsSync(to) && readdirSync(to, { recursive: true }).some(name => /\.(part|tmp|new)|staging/.test(name)) && whole) wrong(`${where}: finished, and a file on its way is left: ${readdirSync(to).join(', ')}`);
    if (!whole) {
      count(`${how}: it says ${got.out.split('\n').at(-1).replace(/\/\S+/g, 'PATH').replace(/\d+/g, 'N').slice(0, 130)}, and the original ${original ? 'opens' : 'is refused'}`);
      if (how !== 'mixed' && original) wrong(`${where}: the original opens, and the converter refuses: ${got.out.slice(-300)}`);
      if (/MixedFiles|belong together/i.test(got.out) && existsSync(to)) wrong(`${where}: it refuses mixed files, and the folder is there`);
      if (existsSync(to)) { const copy = `${to}-seen`; cpSync(to, copy, { recursive: true }); if ((await run(bin('stopped'), ['open', copy])).code === 0) wrong(`${where}: it refuses, and the folder opens`); }
    } else {
      const copy = (await run(bin('stopped'), ['open', to])).code === 0;
      if (copy !== original) wrong(`${where}: the original ${original ? 'opens' : 'is refused'}, and the copy ${copy ? 'opens' : "doesn't"}`);
      else if (copy) { const other = await reads(to); if (other !== reading) wrong(`${where}: the copy reads otherwise: ${other.slice(0, 300)} and ${reading.slice(0, 300)}`); else count(`${how}: the copy reads like the original`); }
    }
    const moved = differs(files(from), source);
    if (moved.length) wrong(`${where}: the source changed: ${moved.join(', ')}`);
  });
  report(`${form}, a killed writer's store`);
}

/** The last record stops in its head and zeros follow, which releases up to 0.8.1 can take for a whole, empty record. The copy has to be like the original: it opens or doesn't, and reads the same. */
async function half(form, store) {
  const cases = ['journal', 'state', 'raw'].flatMap(kind => [5, 20, 45, 'behind the type', 'behind the encoding'].flatMap(spot => [false, true].map(opened => [kind, spot, opened])));
  await each(cases, async ([kind, spot, opened], n, room) => {
    const from = join(room, 'from'), to = join(room, 'to'), seen = join(room, 'seen'), where = `${form}, half a record at the end (${kind}, zeros from ${spot}${opened ? ', opened once' : ''})`;
    cpSync(store, from, { recursive: true });
    const wrote = await run(bin('stopped'), ['last', from, kind]);
    if (wrote.code !== 0) throw new Error(`${where}: ${wrote.out.slice(0, 300)}`);
    const path = join(from, 'records.log'), log = readFileSync(path);
    let last = 0;
    for (let at = 0; at < log.length;) { last = at; let end = at + 40 + log.readUInt16LE(at + 38); end += 5 + log.readUInt32LE(end + 1); for (let list = 0; list < 2; list++) end += 2 + 8 * log.readUInt16LE(end); at = end + 4; }
    const named = 40 + log.readUInt16LE(last + 38);
    truncateSync(path, last + (spot === 'behind the type' ? named : spot === 'behind the encoding' ? named + 1 : spot));
    truncateSync(path, log.length + 5000);
    if (opened) await run(bin('stopped'), ['open', from]);
    const source = files(from);
    cpSync(from, seen, { recursive: true });
    const original = (await run(bin('stopped'), ['open', seen])).code === 0, reading = original ? await reads(seen) : '';
    const got = await run(bin('convert'), [...convert(form), from, to]);
    const copy = existsSync(to) && (await run(bin('stopped'), ['open', to])).code === 0;
    count(`the original ${original ? 'opens' : 'is refused'}, the converter ${got.code === 0 ? 'says done' : 'refuses'}, the copy ${copy ? 'opens' : "doesn't open"}`);
    if (got.code !== 0) { count(`it says: ${got.out.split('\n').at(-1).replace(/\/\S+/g, 'PATH').replace(/\d+/g, 'N').slice(0, 130)}`); if (copy) wrong(`${where}: the converter refuses, and the copy opens`);
      // Once an open has cut the source, the same command has to finish it.
      if (original) {
        await run(bin('stopped'), ['open', from]);
        const again = await run(bin('convert'), [...convert(form), from, to]), other = again.code === 0 ? await reads(to) : '';
        if (again.code !== 0) wrong(`${where}: the source was opened once, and the converter still refuses: ${again.out.slice(-250)}`); else if (other !== reading) wrong(`${where}: finished after the source was opened once, it reads otherwise`); else count('finished once an open had cut the source');
        return;
      }
    }
    else if (copy !== original) wrong(`${where}: the original ${original ? 'opens' : 'is refused'}, and the copy ${copy ? 'opens' : "doesn't"}`);
    else if (copy) { const other = await reads(to); if (other !== reading) wrong(`${where}: the copy reads otherwise: ${other.slice(0, 300)} and ${reading.slice(0, 300)}`); }
    const moved = differs(files(from), source);
    if (moved.length) wrong(`${where}: the source changed: ${moved.join(', ')}`);
  });
  report(`${form}, half a record at the end`);
}

/**
 * An older release wrote the store, and the power goes while the newer one writes its first record there. The open cuts its front off.
 * The converter has to stop until that has happened, whatever the front could be taken for, and to go through afterwards.
 */
async function first() {
  const old = join(DIR, 'old'), before = name => join(realpathSync(o.old), name);
  for (const [program, ...args] of [['aged', 'write', old, o.turns, 'whole'], ['stopped', 'mix', old, o.turns]]) { const one = await run(before(program), args); if (one.code !== 0) throw new Error(`the older ${program} failed: ${one.out.slice(0, 400)}`); }
  // The newer build names its kind of record once a state is kept as patches. That alone writes nothing to the log.
  const length = statSync(join(old, 'records.log')).size, named = await run(bin('stopped'), ['patched', old]), is = kind(old);
  if (named.code !== 0 || !is.named || is.some || statSync(join(old, 'records.log')).size !== length) throw new Error(`the old store isn't ready for its first new record: ${JSON.stringify(is)} ${named.out.slice(0, 300)}`);
  cpSync(old, `${old}-seen`, { recursive: true });
  const values = await reads(`${old}-seen`);
  const spots = [5, 20, 45, 'behind the type', 'behind the encoding', 'in the content', 'one byte short'];
  await each(['journal', 'state', 'filled', 'empty'].flatMap(what => spots.flatMap(spot => ['nothing', 'zeros to its end', 'more zeros'].map(zeros => [what, spot, zeros]))), async ([what, spot, zeros], n, room) => {
    const from = join(room, 'from'), to = join(room, 'to'), path = join(from, 'records.log'), where = `the first new record of an old store is torn (${what}, ${spot}, ${zeros} behind)`;
    cpSync(old, from, { recursive: true });
    const wrote = await run(bin('stopped'), ['last', from, what]), log = readFileSync(path), records = walk(log), last = records.at(-1);
    if (wrote.code !== 0) throw new Error(`${where}: ${wrote.out.slice(0, 300)}`);
    if (last?.at !== length || !last.sealed || records.filter(record => record.sealed).length !== 1 || last.end !== log.length) { wrong(`${where}: NOT the case it should be: ${records.filter(record => record.sealed).length} new records, the last at ${last?.at} of ${log.length}, the old log had ${length}`); return; }
    if (!kind(from).named) wrong(`${where}: a new record, and the MANIFEST doesn't name its kind`);
    truncateSync(path, { 'behind the type': last.named, 'behind the encoding': last.named + 1, 'in the content': Math.min(last.named + 20, last.end - 2), 'one byte short': last.end - 1 }[spot] ?? last.at + spot);
    if (zeros !== 'nothing') truncateSync(path, last.end + (zeros === 'more zeros' ? 5000 : 0));
    if (readFileSync(path).subarray(0, last.end).equals(log)) { count('the zeros are what was there, so it is whole'); return; }
    const source = files(from), got = await run(bin('convert'), [...convert('patches'), from, to]);
    const moved = differs(files(from), source);
    if (moved.length) wrong(`${where}: the source changed: ${moved.join(', ')}`);
    if (got.code === 0) { wrong(`${where}: the converter says done`); wipe(to); }
    else {
      count(`the converter says: ${got.out.split('\n').at(-1).replace(/\/\S+/g, 'PATH').replace(/\d+/g, 'N').slice(0, 190)}`);
      if (existsSync(to)) { const copy = `${to}-seen`; cpSync(to, copy, { recursive: true }); if ((await run(bin('stopped'), ['open', copy])).code === 0) wrong(`${where}: the converter stops, and the folder opens`); }
    }
    const opened = await run(bin('stopped'), ['open', from]), left = readFileSync(path);
    if (opened.code !== 0) { wrong(`${where}: the store itself doesn't open: ${opened.out.slice(0, 300)}`); return; }
    if (!left.equals(log.subarray(0, length))) wrong(`${where}: after the open the log has ${left.length} bytes, the old one had ${length}`);
    const again = await run(bin('convert'), [...convert('patches'), from, to]);
    if (again.code !== 0) { wrong(`${where}: opened, and the converter still stops: ${again.out.slice(-300)}`); return; }
    const read = await reads(to);
    if (read !== values) wrong(`${where}: opened and converted, and it reads otherwise: ${read.slice(0, 300)}`); else count('opened, converted, and it reads like the old store');
  });
  report('the first new record of an old store is torn');
}

/**
 * The log has lost its last records, and branches.bin still says that it held them. The converter has to stop: its copy would say nothing of that.
 * The open says what is missing, or refuses if a state change is among it. After an open the converter goes through.
 */
async function short(form, store) {
  let named = 0;
  await each([[0, false], ...[1, 2, 3, 4, 5].flatMap(many => [false, true].map(front => [many, front]))], async ([many, front], n, room) => {
    const from = join(room, 'from'), to = join(room, 'to'), seen = join(room, 'seen'), log = join(from, 'records.log'), where = `${form}, the log lost its last ${many} records${front ? ' but for the front of one' : ''}`;
    cpSync(store, from, { recursive: true });
    const wrote = await run(bin('stopped'), ['noted', from]), says = held(from), all = walk(readFileSync(log));
    if (wrote.code !== 0) throw new Error(`${where}: ${wrote.out.slice(0, 300)}`);
    if (!says?.whole) { count('branches.bin says nothing of the log'); return; }
    if (says.more || says.records !== all.length) { wrong(`${where}: before the loss branches.bin says ${says.records} records up to number ${says.newest}, and the log has ${all.length}`); return; }
    named++;
    if (!many) { // Only the process is gone, and nothing is lost.
      const got = await run(bin('convert'), [...convert(form), from, to]);
      cpSync(from, seen, { recursive: true });
      if (got.code !== 0) wrong(`${form}, a process ended without closing, and nothing is lost: the converter stops: ${got.out.slice(-300)}`);
      else if (await reads(to) !== await reads(seen)) wrong(`${form}, a process ended without closing: converted, and it reads otherwise`);
      else count('nothing is lost, and the converter goes through');
      return;
    }
    truncateSync(log, all.at(-many).at + (front ? 30 : 0));
    const source = files(from), got = await run(bin('convert'), [...convert(form), from, to]), moved = differs(files(from), source);
    if (moved.length) wrong(`${where}: the source changed: ${moved.join(', ')}`);
    if (got.code === 0) { wrong(`${where}: the converter says done`); return; }
    if (!/open the store, which (says what is missing|cuts it off)/.test(got.out)) wrong(`${where}: the converter stops and doesn't say what to do: ${got.out.slice(-300)}`);
    count(`the converter says: ${got.out.split('\n').at(-1).replace(/\/\S+/g, 'PATH').replace(/\d+/g, 'N').slice(0, 190)}`);
    if (existsSync(to)) { const copy = `${to}-seen`; cpSync(to, copy, { recursive: true }); if ((await run(bin('stopped'), ['open', copy])).code === 0) wrong(`${where}: the converter stops, and the folder opens`); }
    const opened = await run(bin('stopped'), ['open', from]);
    if (opened.code !== 0) { count('a state change is missing, and the store refuses'); if (many < 4) wrong(`${where}: only plain records are missing, and the store refuses: ${opened.out.slice(0, 250)}`); return; }
    if (many >= 4) wrong(`${where}: a state change is missing, and the store opens`);
    cpSync(from, seen, { recursive: true });
    const again = await run(bin('convert'), [...convert(form), from, to]);
    if (again.code !== 0) { wrong(`${where}: opened, and the converter still stops: ${again.out.slice(-300)}`); return; }
    if (await reads(to) !== await reads(seen)) wrong(`${where}: opened and converted, and it reads otherwise`); else count('opened, converted, and it reads like the store');
  });
  report(`${form}, the log lost its end, and branches.bin says so`);
  if (!named) say(`NO RESULT, ${form}: this build's branches.bin says nothing of the log`);
}

/** The first pass has more than the disk kept: a power cut takes the end of the store, and the writer goes on with the same numbers. */
async function lost(form, store) {
  await each(Array.from({ length: 60 }), async (_, n, room) => {
    const from = join(room, 'from'), to = join(room, 'to'), kept = join(room, 'kept'), where = `${form}, the end is lost after a first pass, ${n}`;
    const must = async (...args) => { const one = await run(bin('stopped'), args); if (one.code !== 0) throw new Error(`${where}: ${args[0]} failed: ${one.out.slice(0, 300)}`); };
    cpSync(store, from, { recursive: true });
    await must('write', from, '60', 'one');
    cpSync(from, kept, { recursive: true });
    await must('write', from, '150', 'two');
    await must('copy', form, from, to);
    // What a power cut may leave: the files of the last save, and of the log anything between that save and its end.
    const least = statSync(join(kept, 'records.log')).size, most = statSync(join(from, 'records.log')).size, stays = Math.floor(least + (n % 6 === 0 ? 0 : rand('stays', form, n)) * (most - least));
    truncateSync(join(from, 'records.log'), stays);
    for (const name of readdirSync(kept)) if (name !== 'records.log' && name !== 'blobs') cpSync(join(kept, name), join(from, name));
    if ((await run(bin('stopped'), ['open', from])).code !== 0) { count('the store itself refuses after the cut'); return; }
    if (n % 3) await must('write', from, '150', 'three');
    if (n % 4 === 1) { const more = await run(bin('stopped'), ['copy', form, from, to]); count(more.code === 0 ? 'another first pass goes on' : 'another first pass refuses'); }
    const source = files(from), plain = join(room, 'plain'), reading = join(room, 'reading');
    const one = await run(bin('convert'), [...convert(form), from, plain]);
    if (one.code !== 0) { wrong(`${where}: into a new folder it fails: ${one.out.slice(-300)}`); return; }
    cpSync(plain, reading, { recursive: true });
    const whole = { files: files(plain, true), values: await reads(reading) };
    cpSync(from, `${reading}-from`, { recursive: true });
    if (whole.values !== await reads(`${reading}-from`)) wrong(`${where}: into a new folder it reads otherwise`);
    for (const time of ['first', 'second']) {
      const got = await run(bin('convert'), [...convert(form), from, to]), opens = await look(to, whole, `${where}, ${time} try`);
      if (got.code === 0) { count('it says done, and all is as in a new folder'); if (!opens) wrong(`${where}: it says done, and the folder doesn't open`); await finish(from, to, form, whole, source, where, opens); break; }
      count(`${time} try: ${(/(?:Corruption|InvalidOperation|Io|Err)[^\n]*/.exec(got.out)?.[0] ?? got.out.split('\n').at(-1)).replace(/\/\S+/g, 'PATH').replace(/\d+/g, 'N').slice(0, 110)}`);
      if (opens) wrong(`${where}: it refuses, and the folder opens`);
    }
  });
  report(`${form}, the end is lost after a first pass`);
}

/** A second run that waits on its way to the lock while the first one finishes. Then the new store is used, and only then the second one goes on. */
async function late(form, store) {
  for (const how of ['copy', 'convert']) {
    const [program, args] = how === 'copy' ? ['stopped', ['copy', form]] : ['convert', convert(form)];
    // Every call of the second run up to its lock on the target, once with the target still missing and once with it there.
    const spots = [];
    for (const there of [false, true]) {
      const from = join(DIR, `late-${rooms++}`), to = `${from}-to`, record = `${from}-record`;
      cpSync(store, from, { recursive: true });
      if (there) mkdirSync(to);
      const one = await run('strace', ['-f', '-qq', '-y', '-o', record, '-e', 'trace=statx,stat,newfstatat,mkdir,openat,flock,fcntl,fsync', bin(program), ...args, from, to]);
      if (one.code !== 0) throw new Error(`the recorded run failed: ${one.out.slice(-400)}`);
      const seen = {};
      for (const line of readFileSync(record, 'latin1').split('\n')) {
        const name = /^\d+\s+(\w+)\(/.exec(line)?.[1];
        if (!name) continue;
        seen[name] = (seen[name] ?? 0) + 1;
        if (line.includes(to)) spots.push([there, name, seen[name]]);
        if (name === 'flock' && line.includes(to)) break;
      }
      if (!spots.some(([at, name]) => at === there && name === 'flock')) throw new Error('its lock on the target was not seen');
    }
    const cases = spots.flatMap(spot => ['a branch', 'more in the log', 'more in the source'].map(use => [...spot, use]));
    await each(cases, async ([there, call, number, use], n, room) => {
      const [one, two, to] = ['one', 'two', 'to'].map(name => join(room, name)), where = `${form}, a late ${how} held at ${call} ${number}, then ${use}`;
      cpSync(store, one, { recursive: true });
      cpSync(store, two, { recursive: true });
      if (there) mkdirSync(to);
      let over = false;
      const second = run('strace', ['-f', '-qq', '-o', '/dev/null', '-e', `trace=${call}`, '-e', `inject=${call}:delay_enter=6000000:when=${number}`, bin(program), ...args, two, to]).then(got => { over = true; return got; });
      await new Promise(done => setTimeout(done, 1500));
      const first = await run(bin('convert'), [...convert(form), one, to]);
      if (first.code !== 0) { wrong(`${where}: the first one fails: ${first.out.slice(-300)}`); await second; return; }
      const used = await run(bin('stopped'), use === 'a branch' ? ['branch', to] : use === 'more in the log' ? ['write', to, '150'] : ['open', to]);
      if (used.code !== 0) wrong(`${where}: the new store can't be used: ${used.out.slice(0, 300)}`);
      if (use === 'more in the source') { const more = await run(bin('stopped'), ['write', two, '150']); if (more.code !== 0) count('the source was locked'); }
      const before = files(to);
      count(over ? 'it went on too early' : 'it waited');
      const got = await second, other = differs(files(to), before, ['LOCK']);
      count(got.code === 0 ? 'the late one says done' : `the late one says: ${(/(?:Err|error|refused|Locked|locked|store already)[^\n]*/.exec(got.out)?.[0] ?? got.out).replace(/\/\S+/g, 'PATH').replace(/\d+/g, 'N').slice(0, 110)}`);
      if (other.length) wrong(`${where}: it changed a store that is in use: ${other.join(', ')}`);
      else if (got.code === 0) wrong(`${where}: it says done over a store that is in use`);
    });
    report(`${form}, a late ${how}`);
  }
}

/** A full disk: the target gets less room than it needs, a little more each time, and the same command goes on. */
async function full(form, store) {
  const mount = size => { const { status, stderr } = spawnSync('sudo', ['-n', 'mount', '-o', `remount,size=${size}`, o.full], { encoding: 'utf8' }); if (status) throw new Error(stderr); };
  mount('1g');
  const from = join(DIR, `full-${form}`), to = join(o.full, 'to'), source = files(store);
  cpSync(store, from, { recursive: true });
  const first = await run(bin('convert'), [...convert(form), from, to]);
  if (first.code !== 0) throw new Error(`with room enough it fails: ${first.out.slice(-400)}`);
  const need = readdirSync(to, { recursive: true }).reduce((sum, name) => { const one = statSync(join(to, name)); return sum + (one.isFile() ? one.size + 4096 : 4096); }, 0);
  const reading = join(DIR, `reading-${rooms++}`);
  cpSync(to, reading, { recursive: true });
  const whole = { files: files(to, true), values: await reads(reading) };
  for (let round = 0; round < 6; round++) {
    wipe(to);
    let opens = false;
    for (let part = 0.1 + rand('full', form, round) * 0.1; part < 1.3 && !opens; part += 0.08) {
      mount(Math.ceil(need * part));
      const one = await run(bin('convert'), [...convert(form), from, to]);
      if (one.code === 0) count('then it fits'); else count(`full: ${(/No space[^"\n]*/.exec(one.out)?.[0] ?? one.out.split('\n').at(-1)).slice(0, 80)}`);
      if (one.signal) wrong(`${form}, full disk: ended by ${one.signal}`);
      // The copies that are opened go to the other disk.
      const copy = join(DIR, `seen-${rooms++}`);
      cpSync(to, copy, { recursive: true });
      opens = await look(copy, whole, `${form}, full disk at ${Math.round(part * 100)} %`);
      wipe(copy);
      if ((one.code === 0) !== opens) wrong(`${form}, full disk at ${Math.round(part * 100)} %: it says ${one.code === 0 ? 'done' : 'failed'}, and the folder ${opens ? 'opens' : "doesn't open"}`);
    }
    mount('1g');
    await finish(from, to, form, whole, source, `${form}, full disk, round ${round}`, opens);
  }
  report(`${form}, full disk`);
}

/** A power loss: what was synced stays, and any part of the rest. A folder that opens has to be whole even then. */
async function power(form, store, broken) {
  const { CALLS, MODES, follow, parse, snapshot, writeImage } = await import(pathToFileURL(realpathSync(o.images)));
  const root = join(DIR, `power-${rooms++}`), from = join(root, 'from'), to = join(root, 'to'), record = `${root}-record`, name = `${form}, power cut${broken ? ', BROKEN on purpose: no sync at all' : ''}`;
  mkdirSync(root);
  cpSync(store, from, { recursive: true });
  const start = snapshot(root), source = files(from), was = bad.length;
  const one = await run('strace', ['-f', '-y', '-xx', '-s', '8388608', '-o', record, '-e', `trace=${CALLS}`, ...(broken ? ['-E', `LD_PRELOAD=${process.env.NOSYNC}`] : []), bin('convert'), ...convert(form), from, to]);
  if (one.code !== 0) throw new Error(`the recorded run failed: ${one.out.slice(-400)}`);
  const reading = join(DIR, `reading-${rooms++}`);
  cpSync(to, reading, { recursive: true });
  const whole = { files: files(to, true), values: await reads(reading) };
  const calls = parse(readFileSync(record, 'latin1'));
  let last = 0;
  follow(calls, { root, acks: null, line: () => {}, start, at: (_, i) => { last = i; } });
  // Any moment, and every one of the last eighty, where the small files, the folders and the MANIFEST are written.
  const chosen = new Set([...Array.from({ length: broken ? 0 : 240 }, (_, n) => Math.floor(rand('image', form, n) * last)), ...Array.from({ length: 80 }, (_, n) => last - n).filter(i => i >= 0)]);
  const images = [];
  follow(calls, { root, acks: null, line: () => {}, start, at: (disk, i) => {
    if (!chosen.has(i)) return;
    const mode = Object.keys(MODES)[i % 4], at = join(DIR, `image-${rooms++}`);
    writeImage(disk, root, at, mode, { next: Math.random, int: most => Math.floor(rand('part', form, i, most) * most) });
    images.push([at, `${name}, call ${i} of ${last}, unsynced part ${mode}`]);
    // Nothing but what was synced, once the converter has said that it is done.
    if (i === last) { const only = join(DIR, `image-${rooms++}`); writeImage(disk, root, only, 'lost', { next: () => 0, int: () => 0 }); images.push([only, `${name}, after it said done, only what was synced`, true]); }
  } });
  await each(images, async ([at, where, done]) => {
    count('images');
    if (differs(files(join(at, 'from')), source).length) wrong(`${where}: the source is hurt`);
    const opens = await look(join(at, 'to'), whole, where);
    if (done && !opens) wrong(`${where}: it isn't there or doesn't open`);
    const again = await run(bin('convert'), [...convert(form), join(at, 'from'), join(at, 'to')]);
    if (again.code === 0) { count('the next run finished it'); const other = differs(files(join(at, 'to'), true), whole.files, ['LOCK', 'state.bin']); if (other.length) wrong(`${where}: finished, but other than a run nobody stopped: ${other.slice(0, 5).join(', ')}`); }
    else count(`the next run says: ${(/(?:Corruption|InvalidOperation|Io|Err)[^\n]*/.exec(again.out)?.[0] ?? again.out.split('\n').at(-1)).replace(/\/\S+/g, 'PATH').replace(/\d+/g, 'N').slice(0, 130)}`);
    wipe(at);
  });
  if (!broken) return report(name);
  const caught = bad.length - was;
  bad.length = was;
  for (const key of Object.keys(tally)) delete tally[key];
  say(caught ? `CONTROL as it should be: a converter that never syncs was caught ${caught} times` : 'CONTROL FAILED: a converter that never syncs passed');
  if (!caught) process.exitCode = 1;
}

/** The test itself: a folder that isn't whole has to be noticed. */
async function controls(store, converted) {
  const whole = { files: files(converted, true), values: '' }, was = bad.length;
  const copy = join(DIR, 'control');
  cpSync(converted, copy, { recursive: true });
  const blob = Object.keys(whole.files).filter(name => name.startsWith('blobs/')).sort((a, b) => statSync(join(copy, b)).size - statSync(join(copy, a)).size)[0];
  truncateSync(join(copy, blob), 1000);
  await look(copy, whole, 'CONTROL, meant to be bad');
  const caught = bad.length - was;
  bad.length = was;
  for (const key of Object.keys(tally)) delete tally[key];
  say(caught ? `CONTROL as it should be: a store with a cut blob was caught ${caught} times` : 'CONTROL FAILED: a store with a cut blob passed');
  if (!caught) process.exitCode = 1;
}

const store = await make();
say(`the store: ${Object.keys(files(store)).length} files, log ${statSync(join(store, 'records.log')).size} bytes`);
const patches = await direction('patches', store, false);
await controls(store, patches);
const converted = join(DIR, 'converted');
cpSync(patches, converted, { recursive: true });
await direction('whole', converted, false);
if (only.includes('kills') && FAR) { await direction('patches', store, true); await direction('whole', converted, true); }
if (only.includes('late')) { await late('patches', store); await late('whole', converted); }
if (only.includes('left')) { await left('patches', store); await left('whole', converted); }
if (only.includes('half')) { await half('patches', store); await half('whole', converted); }
if (only.includes('first') && o.old) await first();
if (only.includes('short')) { await short('patches', store); await short('whole', converted); }
if (only.includes('lost')) { await lost('patches', store); await lost('whole', converted); }
if (only.includes('beside')) { await beside('patches', store); await beside('whole', converted); }
if (only.includes('full') && o.full) { await full('patches', store); await full('whole', converted); }
if (only.includes('power') && o.images) { await power('patches', store, true); await power('patches', store); await power('whole', converted); }
say(bad.length ? `K: ${bad.length} BAD` : 'K: at every point it is a whole store or none, the next run finishes it, and the source stays as it was');
if (bad.length) process.exitCode = 1;
