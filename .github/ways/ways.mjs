// What a turn's request body costs on disk: in pieces of several sizes, and as a state that the store keeps in patches.
//   pieces    counted here, with chronicle's rule (least = a quarter of the mean aim, most = eight times it) and file forms.
//             A test below checks the count at chronicle's own size against files that storeBlobAsync writes.
//   patches   written by the store of branch proto/patches, state strategy `patch`, and read back from it.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { JsStore } from './index.js';
import { life } from './life.mjs';

const TURNS = Number(process.env.TURNS ?? 768);
const sha = (bytes) => createHash('sha256').update(bytes).digest('latin1');

// chronicle's gear table and rule, on two 32-bit halves.
const GEAR = (() => {
  const U64 = (1n << 64n) - 1n, out = [];
  for (let i = 0, state = 0x6368726f6e69636cn; i < 256; i++) {
    let z = state = (state + 0x9e3779b97f4a7c15n) & U64;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & U64;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & U64;
    out.push(z ^ (z >> 31n));
  }
  return { high: Uint32Array.from(out, (z) => Number(z >> 32n)), low: Uint32Array.from(out, (z) => Number(z & 0xffffffffn)) };
})();
function* cut(bytes, aim) {
  const least = aim / 4, most = aim * 8, below = 2 ** 32 / aim;
  for (let start = 0; start < bytes.length;) {
    let end = Math.min(start + most, bytes.length), high = 0, low = 0;
    for (let at = start + least; at < end; at++) {
      const sum = ((low << 1) >>> 0) + GEAR.low[bytes[at]];
      high = ((high << 1) + (low >>> 31) + GEAR.high[bytes[at]] + (sum > 0xffffffff ? 1 : 0)) >>> 0;
      low = sum >>> 0;
      if (high < below) { end = at + 1; break; }
    }
    yield bytes.subarray(start, end);
    start = end;
  }
}

/** Counts new files of a body in pieces. With `lists`, the list of pieces is cut into pieces too. */
function pieces(aim, lists = false) {
  const seen = new Set(), sum = { pieces: 0, list: 0, blocks: 0, files: 0, hashed: 0 };
  const file = (part, size) => { sum[part] += size; sum.blocks += Math.ceil(size / 4096) * 4096; sum.files++; };
  const store = (part, bytes, size) => {
    const names = [];
    for (const piece of cut(bytes, size)) {
      const name = sha(piece);
      sum.hashed++;
      if (!seen.has(name)) { seen.add(name); file(part, 43 + piece.length); }
      names.push(name);
    }
    return Buffer.from(names.join(''), 'latin1');
  };
  return { sum, add(body) {
    let list = store('pieces', body, aim);
    if (lists) list = store('list', list, 1024);
    file('list', 39 + list.length);
  } };
}

const filesOf = (at) => readdirSync(at, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => statSync(join(e.parentPath, e.name)).size);
const kb = (n) => (n / 1e3).toFixed(1).padStart(8);
const middle = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];

// The count is chronicle's own.
{
  const at = mkdtempSync(join(tmpdir(), 'ways-check-')), store = JsStore.openOrCreate({ path: at }), counted = pieces(8192);
  for (const { body } of life({ turns: 8, full: 400_000, fold: 60_000, movingStart: true })) {
    await store.storeBlobAsync(body, 'application/json', { chunked: true });
    counted.add(body);
  }
  store.close();
  const files = filesOf(join(at, 'blobs'));
  assert.deepEqual([files.length, files.reduce((a, b) => a + b, 0)], [counted.sum.files, counted.sum.pieces + counted.sum.list]);
  console.log(`checked: storeBlobAsync writes the ${files.length} files and the bytes that are counted here\n`);
}

const LIVES = {
  'with summaries': {},
  'the same without moving cache marks': { marks: false },
  'with summaries, and a start that changes': { movingStart: true },
  'and images': { movingStart: true, images: true },
  'a third of the size': { full: 500_000, fold: 70_000, movingStart: true },
};
console.log(`${TURNS} turns each. Per turn after the first, in kB: bytes, of them lists, on 4 KiB blocks; new files; times the new text`);
for (const [name, options] of Object.entries(LIVES)) {
  const ways = { 'pieces of 8 (today)': pieces(8192), 'of 4': pieces(4096), 'of 2': pieces(2048), 'of 1': pieces(1024),
    'of 4, list cut too': pieces(4096, true), 'of 2, list cut too': pieces(2048, true), 'of 1, list cut too': pieces(1024, true) };
  const at = mkdtempSync(join(tmpdir(), 'ways-')), log = join(at, 'records.log');
  let store = JsStore.openOrCreate({ path: at });
  store.registerState({ id: 'body', strategy: 'patch' });
  const held = [], written = [], grown = [];
  let first, firstLog, fresh = 0, bytes = 0, n = 0, wholes = 0, before = 0;
  for (const turn of life({ turns: TURNS, ...options })) {
    for (const way of Object.values(ways)) way.add(turn.body);
    const began = performance.now();
    const { sequence } = store.setState('body', turn.body);
    held.push(performance.now() - began);
    written.push([sequence, sha(turn.body)]);
    store.sync();
    const size = statSync(log).size;
    if (n && size - before > turn.body.length) wholes++;
    before = size;
    if (n++ === 0) { first = structuredClone(Object.fromEntries(Object.entries(ways).map(([k, w]) => [k, w.sum]))); firstLog = size; }
    else { fresh += turn.fresh; bytes += turn.body.length; }
  }
  const more = n - 1, ratio = (total) => (total / fresh).toFixed(2).padStart(7);
  console.log(`\n${name}: a body of ${(bytes / more / 1e6).toFixed(2)} MB, new text ${kb(fresh / more).trim()} kB`);
  for (const [k, { sum }] of Object.entries(ways)) {
    const d = (part) => (sum[part] - first[k][part]) / more;
    console.log(`  ${k.padEnd(22)}${kb(d('pieces') + d('list'))}${kb(d('list'))}${kb(d('blocks'))}${d('files').toFixed(1).padStart(7)}${ratio((d('pieces') + d('list')) * more)}   ${d('hashed').toFixed(0)} hashes`);
  }
  const total = statSync(log).size - firstLog;
  console.log(`  ${'patches in the log'.padEnd(22)}${kb(total / more)}${' '.repeat(8)}${kb(total / more)}${'0.0'.padStart(7)}${ratio(total)}   ${wholes} whole copies, thread held ${middle(held).toFixed(1)} ms (most ${Math.max(...held).toFixed(0)})`);
  store.close();
  store = JsStore.open({ path: at });
  const read = (i) => { const t = performance.now(), got = store.getStateAt('body', written[i][0]); assert.equal(sha(got), written[i][1], `turn ${i} reads back`); return performance.now() - t; };
  const [oldest, half, newest] = [0, Math.floor(n / 2), n - 1].map(read);
  const step = Math.max(1, Math.floor(n / 64));
  for (let i = 0; i < n; i += step) read(i);
  store.close();
  console.log(`  ${''.padEnd(22)}read back byte for byte after a restart; one body in ${newest.toFixed(0)} ms (newest), ${half.toFixed(0)} (halfway), ${oldest.toFixed(0)} (oldest)`);
}
