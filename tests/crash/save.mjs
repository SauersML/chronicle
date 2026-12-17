// Cuts the power while a build saves its two state files, at the size a long-running host has them.
//   node save.mjs --build <package> --plain <package> [--forgets <0.4.0>] --dir <on a filesystem that clones files>
//     [--sets [--batches]] [--gib 0.25] [--state 18.5] [--heavy 315000] [--seed 1] [--only <words in an image's name>]
// `--plain` makes the store. `--build` opens it and works until it saves the files again; it is copied just before that
// save, just after it and nine calls later. Every image is put together from those copies: each file as it was before
// or after, the temporary file of the next one absent, whole or in part, and the log's unsynced end in part.
// A build that saves its record index in records.idx never syncs that file, so any part of it may be gone after a power cut:
// it is copied around the call that extends it too, and damaged in every way.
// Both open each image, each in its own process. No kill is needed, so this runs wherever files can be cloned.
import { spawnSync } from 'node:child_process';
import { closeSync, constants, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, statSync, truncateSync, writeFileSync, writeSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { lines } from './acks.mjs';
import { BURST_FROM, kinds, load, rng, views } from './model.mjs';

const { values: options } = parseArgs({ options: { build: { type: 'string' }, plain: { type: 'string' }, forgets: { type: 'string' }, dir: { type: 'string' },
  gib: { type: 'string', default: '0.25' }, state: { type: 'string', default: '18.5' }, heavy: { type: 'string', default: '315000' }, seed: { type: 'string', default: '1' }, only: { type: 'string' }, sets: { type: 'boolean', default: false }, batches: { type: 'boolean', default: false } } });
if (options.batches && !options.sets) throw new Error('--batches needs --sets');
const ASKED = options.batches ? ['bulk'] : [];
const [BUILD, PLAIN] = [options.build, options.plain].map(path => realpathSync(path));
const here = name => fileURLToPath(new URL(name, import.meta.url));
// An empty --dir would mean the current folder, and what is below gets deleted.
if (!options.dir) throw new Error('--dir must name the folder for the stores');
const dir = join(realpathSync(options.dir), 'save');
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir);
const [LOG, STATE, INDEX, BRANCHES] = ['records.log', 'state.bin', 'state-indexes.bin', 'branches.bin'];
const STAGING = '.chronicle-checkpoint-a1B2c3';
const PAD = 32_000;
const BURST = 10_300;
const made = [BUILD, PLAIN].map(load);
const common = { heavy: Number(options.heavy), filler: Math.floor((Number(options.gib) * 2 ** 30) / (PAD + 60)), burst: BURST, size: 1200, large: true, pad: PAD, seed: Number(options.seed),
  crowd: { states: 1000, bytes: Number(options.state) * 1e6, all: options.sets, batches: options.batches }, views: made.every(views), kinds: kinds(made[0], ASKED).filter(kind => kinds(made[1], ASKED).includes(kind)) };
const say = text => console.log(`${new Date().toISOString().slice(11, 19)} ${text}`);
const size = path => statSync(path).size;
const sizes = store => [LOG, STATE, INDEX, BRANCHES].map(name => `${name} ${size(join(store, name))}`).join(', ');
const clone = (from, to) => {
  const { status, stderr } = spawnSync('cp', [...(process.platform === 'darwin' ? ['-c', '-R'] : ['-a', '--reflink=always']), from, to], { encoding: 'utf8' });
  if (status) throw new Error(stderr);
};
const node = (script, config, before = []) => {
  const file = join(dir, `${basename(script)}.json`);
  writeFileSync(file, JSON.stringify(config));
  const [command, ...args] = [...before, process.execPath, here(script), file];
  return spawnSync(command, args, { encoding: 'utf8', maxBuffer: 1 << 26 });
};
const write = (config, before) => {
  const { status, signal, stderr } = node('./writer.mjs', config, before);
  if (status !== 0) throw new Error(`the writer ended with ${signal ?? status}: ${stderr.slice(-600)}`);
  return lines(config);
};

const base = join(dir, 'base');
const first = write({ ...common, module: PLAIN, store: base, acks: join(dir, 'base-acks'), until: 0, create: true }).find(line => line.made);
common.base = first.made;
common.crowd.branches = first.crowd;
say(`made by plain: ${sizes(base)}; ${first.crowd} more branches with ${common.crowd.states} states each`);

// The same calls save at the same call each time, so a first run shows where, and a second one is copied there.
const work = { ...common, module: BUILD, until: BURST_FROM + BURST - 40, create: false };
const savesOf = said => { const all = said.filter(line => line.ok && line.i >= BURST_FROM - 1); return all.filter((line, n) => n && line.ok.state !== all[n - 1].ok.state).map(line => line.i); };
clone(base, join(dir, 'whole'));
const undisturbed = write({ ...work, store: join(dir, 'whole'), acks: join(dir, 'whole-acks') });
const [SAVE] = savesOf(undisturbed);
const grows = said => { const all = said.filter(line => line.ok && line.i >= BURST_FROM - 1); return all.filter((line, n) => n && line.ok.idx !== all[n - 1].ok.idx).map(line => line.i); };
const IDX = grows(undisturbed)[0];
rmSync(join(dir, 'whole'), { recursive: true, force: true });
if (!(SAVE > BURST_FROM + 1000 && SAVE % 10 === 0)) throw new Error(`the first save in the burst came at call ${SAVE}, so nothing here would test what it is for. This test is for builds that put saves off (#99); the others save at every sync`);
const RECORDS = 'records.idx';
const copies = {};
const copyAt = i => (copies[i] ??= join(dir, `at-${i}`));
const [before, after, later] = [SAVE - 1, SAVE, SAVE + 9].map(copyAt);
const [idxBefore, idxAfter, idxLater] = IDX ? [IDX - 1, IDX, IDX + 9].map(copyAt) : [];
const store = join(dir, 'store');
const record = join(dir, 'calls');
const acks = join(dir, 'acks');
clone(base, store);
const traced = process.platform === 'linux';
const said = write({ ...work, store, acks, until: Math.max(SAVE, IDX ?? 0) + 10, copies },
  traced ? ['strace', '-f', '-y', '-s', '0', '-o', record, '-e', 'trace=write,writev,pwrite64,ftruncate,fsync,fdatasync,rename,renameat,renameat2'] : []);
if (String(savesOf(said)) !== String(SAVE) || grows(said)[0] !== IDX) throw new Error(`the second run saved at ${savesOf(said)} and extended records.idx at ${grows(said)}, not at ${SAVE} and ${IDX}`);
const logAfter = i => said.find(line => line.ok && line.i === i).ok.log;
for (const [copy, i] of [[before, SAVE - 1], [after, SAVE], [later, SAVE + 9]]) if (size(join(copy, LOG)) !== logAfter(i)) throw new Error(`the copy after call ${i} holds another log than the call left`);
const same = (one, two) => readFileSync(one).equals(readFileSync(two));
for (const name of [STATE, BRANCHES]) if (same(join(before, name), join(after, name))) throw new Error(`${name} did not change in the save`);
// Since #102 this file holds only which fields are registered, so most saves leave it alone.
if (same(join(before, INDEX), join(after, INDEX))) say(`${INDEX} is the same before and after the save, ${size(join(after, INDEX))} bytes`);
for (const name of [STATE, INDEX]) if (!same(join(after, name), join(later, name))) throw new Error(`${name} changed without a save`);
say(`the build saved ${SAVE - BURST_FROM + 1} updates after its last save; before: ${sizes(before)}; after: ${sizes(after)}`);

const idxAt = i => said.find(line => line.ok && line.i === i).ok.idx;
if (IDX) say(`records.idx went from ${idxAt(IDX - 1)} to ${idxAt(IDX)} bytes at call ${IDX}, with ${IDX - BURST_FROM + 1} updates in the burst by then`);
let failed = 0;
const outcomes = {};
const count = name => { outcomes[name] = (outcomes[name] ?? 0) + 1; };
if (traced) {
  // The images below take for granted that each file is synced before it gets its name, and the name before the next file.
  const events = [];
  for (const line of readFileSync(record, 'utf8').split('\n')) {
    const call = /^\d+\s+(?:<\.\.\. )?(\w+)(?:\(| resumed>)(.*)$/.exec(line);
    if (!call || /= -1 /.test(line)) continue;
    const [, name, rest] = call;
    if (name.startsWith('rename')) { const [from, to] = [...rest.matchAll(/"([^"]*)"/g)].map(([, path]) => path); if (to?.startsWith(store)) events.push({ call: 'rename', path: from, to }); continue; }
    const path = /^\d+<([^>]*)>/.exec(rest)?.[1];
    if (path?.startsWith(store)) events.push({ call: /sync/.test(name) ? 'sync' : 'write', path });
  }
  const renames = events.flatMap((event, n) => (event.call === 'rename' ? [n] : []));
  const lastOn = (path, n) => events.slice(0, n).findLast(event => event.path === path)?.call;
  // The MANIFEST names a format feature before the first record that needs it, so it may come ahead of the log.
  const wrong = renames.filter((n, at) => lastOn(events[n].path, n) !== 'sync' || (basename(events[n].to) !== 'MANIFEST' && lastOn(join(store, LOG), n) === 'write')
    || !events.slice(n + 1, renames[at + 1] ?? events.length).some(event => event.call === 'sync' && event.path === store));
  const short = path => (path === store ? 'directory' : basename(path).startsWith('.chronicle') ? 'temporary file' : basename(path));
  const final = renames.findLast(n => basename(events[n].to) === STATE);
  const shown = events.slice(Math.max(0, final - 4), final + 16).map(event => (event.call === 'rename' ? `rename to ${basename(event.to)}` : `${event.call} ${short(event.path)}`)).filter((text, n, all) => text !== all[n - 1]);
  say(`${renames.length} renames recorded, ${wrong.length} without the file, the log or the directory synced in time${wrong.length ? ` (${wrong.map(n => basename(events[n].to)).join(', ')})` : ''}; the save: ${shown.join(', ')}`);
  const index = events.flatMap((event, n) => (event.call === 'write' && event.path === join(store, RECORDS) ? [n] : []));
  const early = index.filter(n => lastOn(join(store, LOG), n) !== 'sync');
  if (IDX) say(`${index.length} writes to records.idx recorded, ${early.length} of them before the log was synced`);
  if (early.length || (IDX && !index.length)) { failed++; count('BAD records.idx was written ahead of the log'); }
  if (wrong.length || !renames.length) { failed++; count('BAD the order of syncs and renames'); }
}

function zero(path, from, to) {
  const file = openSync(path, 'r+');
  writeSync(file, Buffer.alloc(to - from), 0, to - from, from);
  closeSync(file);
}
/** Puts `source` at `to` as a disk could hold it that got only part of what lies after `start`. */
function part(source, to, shape, r, start = 0) {
  rmSync(to, { force: true });
  if (shape === 'absent') return 'absent';
  if (shape === 'empty') { writeFileSync(to, ''); return 'empty'; }
  copyFileSync(source, to, constants.COPYFILE_FICLONE);
  const all = size(to);
  const at = shape === 'short' ? Math.max(start + 1, all - 1 - r.int(4000)) : start + 1 + r.int(all - start - 1);
  if (shape === 'cut' || shape === 'short' || shape === 'zeros') truncateSync(to, at);
  if (shape === 'zeros') truncateSync(to, all);
  if (shape === 'hole') { const page = Math.max(start, Math.floor(at / 4096) * 4096); zero(to, page, Math.min(Math.floor(at / 4096) * 4096 + 4096, all)); return `one page of zeros at ${page} of ${all}`; }
  return shape === 'whole' ? 'whole' : `${shape} at ${at} of ${all}`;
}
/** Damages the end of a log from `kept`, its length at the last sync. */
function tail(path, kept, mode, r) {
  const all = size(path);
  if (mode === 'whole') return 'whole';
  const at = mode === 'lost' ? kept : kept + r.int(all - kept);
  if (mode === 'hole') { const page = Math.floor(at / 4096) * 4096; zero(path, Math.max(page, kept), Math.min(page + 4096, all)); return `one page of zeros at ${page - kept}`; }
  truncateSync(path, at);
  if (mode === 'zeros') truncateSync(path, all);
  return `${mode} at ${at - kept} of ${all - kept} unsynced bytes`;
}

const images = [];
const image = (group, name, from, to, make, strict = true, turns = false) => images.push({ group, name, from, to, make, strict, turns });
const pick = (target, names, source) => { for (const name of names) { rmSync(join(target, name)); copyFileSync(join(source, name), join(target, name), constants.COPYFILE_FICLONE); } };
const PARTS = ['absent', 'empty', 'cut', 'short', 'zeros', 'hole', 'whole'];
for (const shape of PARTS) {
  image('both files old, state.bin being written', shape, SAVE, SAVE, (target, r) => { clone(after, target); pick(target, [STATE, INDEX, BRANCHES], before); return part(join(after, STATE), join(target, STAGING), shape, r); });
  image('state.bin new, state-indexes.bin old and being written', shape, SAVE, SAVE, (target, r) => { clone(after, target); pick(target, [INDEX, BRANCHES], before); return part(join(after, INDEX), join(target, STAGING), shape, r); });
  image('both files new, branches.bin old and being written', shape, SAVE, SAVE, (target, r) => { clone(after, target); pick(target, [BRANCHES], before); return part(join(after, BRANCHES), join(target, STAGING), shape, r); });
}
image('all files new', 'nothing else', SAVE, SAVE, target => clone(after, target));
for (const mode of ['whole', 'lost', ...Array(4).fill(['cut', 'zeros', 'hole']).flat()]) {
  image('just before the save, files at their oldest', `log ${mode}`, mode === 'whole' ? SAVE - 1 : SAVE - 10, SAVE - 1, (target, r) => { clone(before, target); return tail(join(target, LOG), logAfter(SAVE - 10), mode, r); }, mode !== 'hole');
}
for (const mode of ['whole', 'lost', ...Array(2).fill(['cut', 'zeros', 'hole']).flat()]) {
  image('just after the save', `log ${mode}`, mode === 'whole' ? SAVE + 9 : SAVE, SAVE + 9, (target, r) => { clone(later, target); return tail(join(target, LOG), logAfter(SAVE), mode, r); }, mode !== 'hole');
}
if (IDX) {
  const idx = (name, make) => image('records.idx just extended', name, IDX, IDX, (target, r) => { clone(idxAfter, target); return make(join(target, RECORDS), r); }, true, true);
  for (const shape of ['absent', 'empty', 'whole']) idx(shape, (to, r) => part(join(idxAfter, RECORDS), to, shape, r));
  idx('as it was before', to => { rmSync(to); copyFileSync(join(idxBefore, RECORDS), to); });
  for (const shape of ['cut', 'short', 'zeros', 'hole', 'hole']) idx(`its newest part, ${shape}`, (to, r) => part(join(idxAfter, RECORDS), to, shape, r, idxAt(IDX - 1)));
  for (const shape of ['cut', 'zeros', 'hole', 'hole']) idx(`anywhere, ${shape}`, (to, r) => part(join(idxAfter, RECORDS), to, shape, r));
  for (const mode of ['lost', 'cut', 'zeros', 'hole']) for (const shape of ['whole', 'hole']) {
    image('nine calls after records.idx was extended', `log ${mode}, records.idx ${shape}`, IDX, IDX + 9, (target, r) => {
      clone(idxLater, target);
      return `${tail(join(target, LOG), logAfter(IDX), mode, r)}; ${part(join(idxLater, RECORDS), join(target, RECORDS), shape, r, idxAt(IDX - 1))}`;
    }, mode !== 'hole', true);
  }
  image('beyond a power cut: records.idx from a later moment than the rest', 'swapped', IDX - 1, IDX - 1, target => { clone(idxBefore, target); pick(target, [RECORDS], idxAfter); }, false, true);
}
// These can't happen while the disk keeps what it said it had synced. A store may refuse them, but not show less and stay silent.
image('beyond a power cut: state.bin old, state-indexes.bin new', 'swapped', SAVE, SAVE, target => { clone(after, target); pick(target, [STATE, BRANCHES], before); }, false);
for (const name of [STATE, INDEX]) for (const shape of ['empty', 'cut', 'short', 'zeros', 'hole', 'hole', 'hole']) {
  image(`beyond a power cut: ${name} itself in part`, shape, SAVE, SAVE, (target, r) => { clone(after, target); return part(join(after, name), join(target, name), shape, r); }, false);
}

const check = (module, target, { from, to }, change = {}) => {
  const { status, signal, stdout, stderr } = node('./check-save.mjs', { ...work, acks, module, copy: target, from, to, ...change });
  return status === 0 ? JSON.parse(stdout) : { aborted: `${signal ?? status} ${stderr.slice(-300)}` };
};
const verdict = got => got.aborted ? ['ended the process', got.aborted] : got.refused ? ['refused to open', got.refused] : got.wrong ? ['SHOWS WRONG DATA', got.wrong]
  : got.readError ? ['a call threw', got.readError] : got.later ? ['WRONG AFTER WORKING ON', got.later] : got.closeError ? ['close threw', got.closeError] : ['right', null];
const bad = [];
for (const [n, one] of images.entries()) {
  if (options.only && !options.only.split(',').some(words => `${one.group}: ${one.name}`.includes(words))) continue;
  const source = join(dir, 'image');
  rmSync(source, { recursive: true, force: true });
  const how = one.make(source, rng(`${options.seed}/${n}`, 0));
  const results = [['build', BUILD], ['plain', PLAIN]].map(([who, module]) => {
    const target = join(dir, `by-${who}`);
    rmSync(target, { recursive: true, force: true });
    clone(source, target);
    const got = check(module, target, one, one.turns ? { turns: who === 'build' ? [PLAIN, BUILD] : [BUILD, PLAIN] } : {});
    const [short, detail] = verdict(got);
    say(`${one.group}: ${one.name}${how ? ` (${how})` : ''}, opened by ${who}: ${short}${detail ? `: ${detail}` : ''}; calls ${got.shows ?? '?'} of ${one.from} to ${one.to}; ${got.openMs} ms, ${got.peakMiB} MiB${got.rebuilt ? `; indexes registered again: ${got.rebuilt}` : ''}${got.torn ? `; ${got.torn}` : ''}`);
    count(`${one.group}${one.strict ? '' : `, ${one.name}`}, opened by ${who}: ${short}${got.rebuilt ? ', an index had to be registered again' : ''}`);
    return { who, short, detail };
  });
  const silent = /WRONG/;
  for (const { who, short, detail } of results) {
    // What only plain gets wrong beyond a power cut is no fault of the build; both are printed above.
    const worse = one.strict ? short !== 'right' : who === 'build' && (silent.test(short) || (short !== 'right' && results[1].short === 'right'));
    if (worse || (!one.strict && /log hole/.test(one.name) && silent.test(short))) bad.push(`${one.group}: ${one.name} (${how}), opened by ${who}: ${short}: ${detail}`);
  }
}

// Images that must be found bad, or the checks above prove nothing.
const control = (name, module, make, range, change) => {
  const target = join(dir, 'control');
  rmSync(target, { recursive: true, force: true });
  make(target);
  const [short, detail] = verdict(check(module, target, range, change));
  say(`control, ${name}: ${short}${detail ? `: ${detail}` : ''}`);
  count(`control, ${name}: ${short === 'right' ? 'NOT FOUND' : 'found'}`);
  if (short === 'right') bad.push(`control not found: ${name}`);
};
const held = { from: SAVE - 10, to: SAVE - 1 };
control('synced calls cut off the log', BUILD, target => { clone(before, target); truncateSync(join(target, LOG), logAfter(SAVE - 20)); }, held);
control('one synced call too few', BUILD, target => { clone(before, target); truncateSync(join(target, LOG), logAfter(SAVE - 11)); }, held);
// It refuses a store with a long batch, which has format version 2, and so would prove nothing there.
if (options.forgets && !options.batches) {
  const module = realpathSync(options.forgets);
  const old = load(module);
  control('a release that replays nothing', module, target => clone(before, target), held, { views: views(old) && common.views, kinds: common.kinds.filter(kind => kinds(old).includes(kind)) });
}
for (const key of Object.keys(outcomes).sort()) console.log(`${String(outcomes[key]).padStart(5)}  ${key}`);
for (const one of bad) console.log(`BAD ${one}`);
console.log(`${images.length} images, each opened by both; ${bad.length + failed} bad`);
rmSync(dir, { recursive: true, force: true });
process.exit(bad.length || failed ? 1 : 0);
