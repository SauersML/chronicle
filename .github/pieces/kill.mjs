// The tool on a larger made-up store: what it saves, how long it takes, and whether it can be killed at any moment.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { JsStore } from './index.js';

const HOME = process.env.WORK_DIR, BODIES = Number(process.env.BODIES ?? 200), KILLS = Number(process.env.KILLS ?? 40);
let s = 20260101n;
const next = () => { s ^= (s << 13n) & 0xffffffffffffffffn; s ^= s >> 7n; s ^= (s << 17n) & 0xffffffffffffffffn; return Number(s % 1_000_003n) / 1_000_003; };
const words = Array.from({ length: 4000 }, () => Array.from({ length: 2 + Math.floor(next() * 8) }, () => 'abcdefghijklmnopqrstuvwxyz'[Math.floor(next() * 26)]).join(''));
const text = (bytes) => { let out = ''; while (out.length < bytes) out += words[Math.floor(next() * words.length)] + (next() < 0.1 ? '.\n' : ' '); return out.slice(0, bytes); };
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const filesOf = (at) => readdirSync(join(at, 'blobs'), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
const disk = (at) => filesOf(at).reduce((n, f) => n + Math.ceil(statSync(f).size / 4096) * 4096, 0);

const full = join(mkdtempSync(join(HOME, 'tool-')), 'store');
const store = JsStore.openOrCreate({ path: full });
const system = text(20_000), hashes = [];
let rows = Array.from({ length: 600 }, () => ({ role: 'user', content: text(2_000) }));
for (let i = 0; i < BODIES; i++) {
  for (let k = 0; k < 6; k++) rows.push({ role: k % 2 ? 'assistant' : 'user', content: text(2_000) });
  if (rows.length > 750) rows = [{ role: 'assistant', content: text(4_000) }, ...rows.slice(100)];
  hashes.push(store.storeBlob(Buffer.from(JSON.stringify({ system: i % 10 ? system : `Day ${i}. ${system}`, messages: rows })), 'application/json'));
}
hashes.push(store.storeBlob(Buffer.from(text(100_000)), 'text/plain'));
store.close();
const small = join(mkdtempSync(join(HOME, 'tool-')), 'store');
cpSync(full, small, { recursive: true });

const tool = (at, ...args) => spawnSync('python3', ['tools/chunk-blobs.py', at, ...args], { encoding: 'utf8' });
const readsBack = (at, why) => {
  const open = JsStore.open({ path: at });
  for (const hash of hashes) assert.equal(sha(open.getBlob(hash)), hash, why);
  open.close();
};
const timed = (name, run) => { const t = performance.now(); const got = run(); assert.equal(got.status, 0, got.stderr); console.log(`${name}: ${((performance.now() - t) / 1000).toFixed(1)} s\n  ${got.stdout.trim()}`); };

console.log(`${BODIES} bodies, ${filesOf(full).length} files, ${(disk(full) / 1e6).toFixed(1)} MB on disk`);
timed('only looking', () => tool(full));
timed('rewriting', () => tool(full, '--apply'));
readsBack(full, 'after one whole run');
console.log(`after: ${filesOf(full).length} files, ${(disk(full) / 1e6).toFixed(1)} MB on disk, every hash reads back`);

let kills = 0, partly = 0;
for (; kills < KILLS; kills++) {
  const child = spawn('python3', ['tools/chunk-blobs.py', small, '--apply'], { stdio: 'ignore' });
  const ended = new Promise((done) => child.on('exit', (code, signal) => done(signal)));
  const timer = setTimeout(() => child.kill('SIGKILL'), 100 + next() * 2_000);
  const signal = await ended;
  clearTimeout(timer);
  if (signal !== 'SIGKILL') break;
  if (filesOf(small).some((f) => f.includes('.chronicle-blob-'))) partly++;
  readsBack(small, `after kill ${kills + 1}`);
}
timed(`killed ${kills} times, ${partly} of them in the middle of a file, every hash read back each time; then the last run`, () => tool(small, '--apply'));
readsBack(small, 'after the last run');
const names = (at) => filesOf(at).map((f) => f.slice(-64)).sort();
assert.deepEqual(names(small), names(full), 'the same files as one whole run');
console.log('the same files as one whole run');
