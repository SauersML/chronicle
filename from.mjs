// Bodies as patches that copy new text from the records of the messages: bytes, time for each body, and cold reads.
// All made up. For a throwaway Linux runner: it empties the system's disk cache.   from.mjs [bytes] [between] [cold] [images]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { JsStore } from './index.js';
import { life } from './life.mjs';

const WAYS = { 'patch': 'patch', 'patch from log': 'patch_from_log' };
const wanted = process.argv.slice(2);
const sha = (bytes) => createHash('sha256').update(bytes).digest('latin1');
/** How a step that names text starts in the log. */
const FROM = Buffer.from([0x81, 0xa4, ...Buffer.from('From')]);
const fresh = () => mkdtempSync(join(tmpdir(), 'from-'));
const kB = (bytes) => (bytes / 1e3).toFixed(1).padStart(8);
const at = (sorted, share) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))].toFixed(1);
const cold = () => { execFileSync('sync'); execFileSync('sudo', ['sh', '-c', 'echo 3 > /proc/sys/vm/drop_caches']); };
const status = (name) => Number(new RegExp(`^${name}:\\s+(\\d+) kB`, 'm').exec(readFileSync('/proc/self/status', 'utf8'))[1]) / 1e3;
/** What `call` gives, and by how many MB the process grew at most meanwhile. */
function memory(call) {
  writeFileSync('/proc/self/clear_refs', '5');   // the highest so far is now what is in use
  const before = status('VmRSS'), got = call();
  return { got, grew: Math.max(0, status('VmHWM') - before) };
}
const fromDisk = () => Number(/^read_bytes: (\d+)/m.exec(readFileSync('/proc/self/io', 'utf8'))[1]);

/** How often `bytes` are in a file, which may be larger than memory. */
function count(file, bytes) {
  const part = Buffer.alloc(1 << 26), fd = openSync(file);
  let found = 0;
  // Each part starts with the end of the one before, one byte short of a whole match.
  for (let kept = 0, got; (got = readSync(fd, part, kept, part.length - kept, null)) > 0;) {
    const now = part.subarray(0, kept + got);
    for (let i = now.indexOf(bytes); i >= 0; i = now.indexOf(bytes, i + 1)) found++;
    kept = Math.min(now.length, bytes.length - 1);
    part.copyWithin(0, now.length - kept, now.length);
  }
  closeSync(fd);
  return found;
}

/** Text that is in no body, as other agents' messages would be, in entries of 4 kB. */
function* others(bytes) {
  for (let i = 0, n = 0; n < bytes; i++) {
    let text = '';
    while (text.length < 4_000) text += `${createHash('sha256').update(`${bytes}-${i}-${text.length}`).digest('base64')} `;
    n += text.length;
    yield Buffer.from(JSON.stringify({ text }));
  }
}

/** Writes a life: each message to its list, then the body that has it. */
function write(strategy, options, between = 0) {
  console.error(`[life] ${strategy} ${JSON.stringify(options)} ${between} bytes between`);
  const path = fresh(), log = join(path, 'records.log'), store = JsStore.openOrCreate({ path });
  store.registerState({ id: 'messages', strategy: 'append_log' });
  store.registerState({ id: 'other', strategy: 'append_log' });
  store.registerState({ id: 'body', strategy });
  const noise = [...others(between)], turns = [];
  for (const { body, fresh: added, said, shown, oldest } of life(options)) {
    if (options.kept) for (const image of shown) store.storeBlob(image, 'image/png');
    for (const message of said) store.appendToState('messages', message);
    for (const entry of noise) store.appendToState('other', entry);
    const before = statSync(log).size;
    let ms;
    const { got: { id, sequence }, grew } = memory(() => {
      const began = performance.now(), record = store.setState('body', body);
      ms = performance.now() - began;
      return record;
    });
    turns.push({ id, sequence, ms, grew, bytes: statSync(log).size - before, size: body.length, added, oldest, image: shown.length > 0, sha: sha(body) });
  }
  store.close();
  return { path, turns, size: statSync(log).size };
}

/** Stored whole, or made of names alone: a read ends with either. */
const isWhole = (turn) => turn.bytes > turn.size;
const isAlone = (turn) => !isWhole(turn) && turn.bytes > turn.added + 40_000;

/** How many bodies can't be read if a turn's messages are damaged later, for each turn whose messages have left the bodies:
 *  those up to the next stored whole, or made of names alone after they left. The tests hold that rule; this counts by it. */
const reach = (turns) => turns.flatMap((_, i) => {
  const end = turns.findIndex((turn, j) => j > i && (isWhole(turn) || (isAlone(turn) && turn.oldest > i)));
  return end < 0 ? [] : [end - i];
}).sort((a, b) => a - b);

/** What agent-framework's log writes for the same bodies: today each whole, and in pieces that they share. */
async function blobs(options) {
  const path = fresh(), store = JsStore.openOrCreate({ path });
  let whole = 0, count = 0;
  for (const { body } of life(options)) {
    await store.storeBlobAsync(body, 'application/json', { chunked: true });
    whole += body.length;
    count++;
  }
  store.close();
  const files = readdirSync(join(path, 'blobs'), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  const bytes = files.reduce((n, entry) => n + statSync(join(entry.parentPath, entry.name)).size, 0);
  console.log(`  a day of ${count} turns: ${(whole / 1e6).toFixed(0)} MB with each body whole, as blobs; ${(bytes / 1e6).toFixed(1)} MB in ${files.length} files, as blobs in pieces`);
}

function report(name, { path, turns }) {
  // Those count for themselves: how often one has to be is another question.
  const whole = turns.filter(isWhole), alone = turns.filter(isAlone), patches = turns.filter((turn) => !isWhole(turn) && !isAlone(turn));
  const sum = (list, key) => list.reduce((n, turn) => n + turn[key], 0);
  const ms = patches.map((turn) => turn.ms).sort((a, b) => a - b);
  console.log(`  ${name.padEnd(16)} a patch ${kB(sum(patches, 'bytes') / patches.length)} kB (new text ${kB(sum(patches, 'added') / patches.length)}); `
    + `the largest ${kB(Math.max(...patches.map((turn) => turn.bytes)))} kB, ${whole.length} whole of ${turns.length}; the thread is held ${at(ms, 0.5)} ms, 99 of 100 below ${at(ms, 0.99)}, most ${at(ms, 1)}`);
  const slow = [...whole.slice(1), ...alone].map((turn) => turn.ms.toFixed(0));
  console.log(`${' '.repeat(18)} the day ${(sum(turns, 'bytes') / 1e6).toFixed(2)} MB for the bodies; ${alone.length} made of names alone, ${kB(sum(alone, 'bytes') / (alone.length || 1)).trim()} kB each; `
    + `those and later whole ones held it ${slow.join(', ') || 'never'} ms; storing one took up to ${Math.max(...turns.map((turn) => turn.grew)).toFixed(0)} MB of memory; `
    + `${patches.filter((turn) => turn.added >= 128 && turn.bytes > turn.added).length} patches have all their new text again`);
  const images = patches.filter((turn) => turn.image).map((turn) => turn.ms).sort((a, b) => a - b);
  if (images.length) console.log(`${' '.repeat(18)} ${images.length} patches with a new image held it ${at(images, 0.5)} ms, most ${at(images, 1)}`);
  const named = count(join(path, 'records.log'), FROM);
  if (named) {
    const reached = reach(turns);
    console.log(`${' '.repeat(18)} ${(named / patches.length).toFixed(1)} named texts in a patch; damage to one turn's messages reaches `
      + (reached.length ? `${at(reached, 0.5)} bodies at the median and ${at(reached, 1)} at most (${reached.length} turns)` : 'every body to the end of this life'));
  }
  const store = JsStore.open({ path });
  for (const turn of turns) assert.equal(sha(store.getStateAtRecord('body', turn.id)), turn.sha);
  store.close();
}

const KINDS = { 'as usual': {}, 'with images': { images: true }, 'the start changes at times': { movingStart: true }, 'short bodies': { full: 200_000, fold: 40_000 } };
const kept = {};
if (wanted.includes('bytes')) console.log('== 1. bytes and time, bodies of 1.5 MB, 600 turns; every body is read back and compared');
for (const [kind, options] of wanted.includes('bytes') ? Object.entries(KINDS) : []) {
  console.log(` ${kind}`);
  await blobs({ turns: 600, ...options });
  for (const [name, strategy] of Object.entries(WAYS)) {
    const written = write(strategy, { turns: 600, ...options });
    report(name, written);
    if (kind === 'as usual') kept[name] = written;
  }
}

if (wanted.includes('between')) console.log('\n== 2. time when much else was logged between two bodies, 100 turns (30 with 20 MB)');
for (const between of wanted.includes('between') ? [100_000, 1_000_000, 4_000_000, 20_000_000] : []) {
  console.log(` ${between / 1e6} MB between two bodies`);
  for (const [name, strategy] of Object.entries(WAYS)) report(name, write(strategy, { turns: between > 4e6 ? 30 : 100 }, between));
}

if (wanted.includes('cold')) {
  console.log('\n== 3. reads from a cold disk, by record and by sequence');
  for (const [name, strategy] of Object.entries(WAYS)) kept[name] ??= write(strategy, { turns: 600 });
  for (const between of [100_000, 400_000]) {
    for (const [name, strategy] of Object.entries(WAYS)) kept[`${name}, ${between / 1e6} MB between`] = write(strategy, { turns: 600 }, between);
  }
}
if (wanted.includes('images')) {
  console.log('== 4. an image of 200 kB in every fifth turn, 600 turns, then reads from a cold disk');
  for (const [name, isKept] of [['not kept as blobs', false], ['kept as blobs', true]]) {
    kept[name] = write('patch_from_log', { turns: 600, images: true, kept: isKept });
    report(name, kept[name]);
  }
}
for (const [name, { path, turns, size }] of wanted.includes('cold') || wanted.includes('images') ? Object.entries(kept) : []) {
  const patches = turns.filter((turn) => !isWhole(turn) && !isAlone(turn)), naming = patches.filter((turn) => turn.bytes < turn.added / 2);
  console.log(` ${name}: the log grew by ${kB(size / turns.length).trim()} kB a turn; ${naming.length} of ${patches.length} patches name most of their new text`);
  const firstWhole = turns.findIndex((turn, i) => i > 0 && (isWhole(turn) || isAlone(turn)));
  assert.ok(firstWhole > (wanted.includes('images') ? 10 : 100), `the premise: a long way to the first whole one, ${firstWhole}`);
  const places = { 'newest': turns.length - 1, 'last before a whole one': firstWhole - 1, 'the next whole one': firstWhole, [`${Math.floor(firstWhole / 2)} patches on`]: Math.floor(firstWhole / 2), 'oldest': 0 };
  for (const [why, i] of Object.entries(places)) {
    const times = ['getStateAtRecord', 'getStateAt'].map((read) => {
      const store = JsStore.open({ path });
      cold();
      const bytes = fromDisk();
      let ms;
      const { got, grew } = memory(() => {
        const began = performance.now(), value = store[read]('body', read === 'getStateAt' ? turns[i].sequence : turns[i].id);
        ms = performance.now() - began;
        return value;
      });
      const loaded = fromDisk() - bytes;
      assert.equal(sha(got), turns[i].sha);
      const again = performance.now();
      store[read]('body', read === 'getStateAt' ? turns[i].sequence : turns[i].id);
      const warm = performance.now() - again;
      store.close();
      return `${ms.toFixed(0).padStart(5)} ms (${(loaded / 1e6).toFixed(1)} MB from the disk, ${grew.toFixed(0)} MB of memory), warm ${warm.toFixed(0)} ms`;
    });
    console.log(`  ${why.padEnd(26)} by record ${times[0]}; by sequence ${times[1]}`);
  }
}
