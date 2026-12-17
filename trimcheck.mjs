// Does the repaired trim-records-log.py judge a damaged log as chronicle's own open does? Made-up records only. node trimcheck.mjs CASES SEED
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, statSync, writeFileSync, writeSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { JsStore } from '@animalabs/chronicle';

const CASES = Number(process.argv[2]); let seed = Number(process.argv[3]);
const random = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
const below = n => Math.floor(random() * n), pick = l => l[below(l.length)];
const record = (id, payload, type = 'note', refs = below(3)) => {
  const head = Buffer.alloc(38); head.write('REC\0', 'latin1'); head[4] = 1; head.writeBigUInt64LE(BigInt(id), 6); head.writeBigUInt64LE(BigInt(id), 14); head.writeBigUInt64LE(1n, 22); head.writeBigInt64LE(1700000000000n, 30);
  const t = Buffer.alloc(2 + type.length + 1 + 4); t.writeUInt16LE(type.length); t.write(type, 2); t[2 + type.length] = 2; t.writeUInt32LE(payload.length, 3 + type.length);
  const tail = Buffer.alloc(2 + 8 * refs + 2 + 4); tail.writeUInt16LE(refs); tail.writeUInt32LE(crc32(payload), tail.length - 4);
  return Buffer.concat([head, t, payload, tail]);
};
const noise = n => Buffer.from(Array.from({ length: n }, () => below(256)));
const root = mkdtempSync(join(tmpdir(), 'trim-')), empty = join(root, 'empty');
{ const s = JsStore.openOrCreate({ path: empty }); s.close(); }
const base = readFileSync(join(empty, 'records.log'));
const newest = base.length ? 1000 : 0; // above whatever ids a new store's own records have

function log() { // whole records, some of whose payloads hold a piece of another log
  const out = [base], starts = []; let at = base.length, id = newest;
  for (let n = 1 + below(12); n > 0; n--) {
    id += 1 + below(3);
    const image = () => Buffer.concat([noise(below(20)), record(pick([1, id - 1, id, id + 1, id + 50, 1e6]), noise(below(60)))]);
    const r = record(id, pick([() => noise(below(200)), () => Buffer.alloc(0), image, () => Buffer.concat([image(), image().subarray(0, 60)]), () => noise(70_000), () => Buffer.from('REC\0REC\0REC\0')])());
    starts.push(at); out.push(r); at += r.length;
  }
  return [Buffer.concat(out), starts];
}
const damages = {
  'cut short': (b) => b.subarray(0, below(b.length + 1)),
  'one byte': (b) => { if (b.length) b[below(b.length)] ^= 1 + below(255); return b; },
  'payload length': (b, s) => { const at = pick(s) + 45; if (at + 4 <= b.length) b.writeUInt32LE(pick([0, 1, below(300), below(b.length), 0xffffffff, 200 * 2 ** 20 + 1]), at); return b; },
  'id': (b, s) => { const at = pick(s) + 6; if (at + 8 <= b.length) b.writeBigUInt64LE(pick([0n, 1n, 2n ** 40n, 2n ** 64n - 1n]), at); return b; },
  'version': (b, s) => { const at = pick(s) + 4; if (at < b.length) b[at] = 2; return b; },
  'zeros at the end': (b) => Buffer.concat([b, Buffer.alloc(below(9000))]),
  'noise at the end': (b) => Buffer.concat([b, noise(below(300))]),
  'half a record at the end': (b) => { const r = record(1e7, noise(below(300))); return Buffer.concat([b, r.subarray(0, below(r.length))]); },
  'noise in the middle': (b, s) => { const at = pick(s); return Buffer.concat([b.subarray(0, at), noise(1 + below(100)), b.subarray(at)]); },
  'a record twice': (b, s) => { const at = pick(s); return Buffer.concat([b, b.subarray(at, at + 100 + below(200))]); },
  'a hole of zeros': (b, s) => { const at = pick(s) + below(60); b.fill(0, Math.min(at, b.length), Math.min(b.length, at + below(200))); return b; },
};
const tally = {}, wrong = []; let different = 0;
for (let k = 0; k < CASES; k++) {
  let [bytes, starts] = log(); const did = [];
  for (let n = pick([0, 1, 1, 1, 2, 3]); n > 0; n--) { const name = pick(Object.keys(damages)); did.push(name); bytes = Buffer.from(damages[name](bytes, starts)); }
  const dir = join(root, `c${k % 50}-${k}`); cpSync(empty, dir, { recursive: true });
  const path = join(dir, 'records.log'), copy = join(root, `t${k}.log`); writeFileSync(path, bytes); writeFileSync(copy, bytes);
  let said = ''; try { JsStore.open({ path: dir }).close(); } catch (e) { said = String(e.message); }
  const left = readFileSync(path);
  const refused = /valid records after it/.test(said), other = said && !refused;
  const run = spawnSync('python3', ['-I', 'trim.py', copy, '--apply'], { encoding: 'utf8' });
  const kept = readFileSync(copy), junk = existsSync(`${copy}.tail-junk`) ? readFileSync(`${copy}.tail-junk`) : Buffer.alloc(0);
  let fine;
  if (refused) fine = run.status === 1 && kept.equals(bytes) && /NOT A TORN TAIL/.test(run.stdout) && junk.length === 0;
  // What open keeps of the log; it may add records of its own behind that, so only the kept part is compared.
  else fine = run.status === 0 && Buffer.concat([kept, junk]).equals(bytes) && left.length >= kept.length && left.subarray(0, kept.length).equals(kept) && (left.length === kept.length || !left.subarray(kept.length, kept.length + 8).equals(bytes.subarray(kept.length, kept.length + 8)));
  const verdict = refused ? 'refused, nothing cut' : kept.length < bytes.length ? 'end cut' : 'whole';
  tally[verdict] = (tally[verdict] ?? 0) + 1; if (other) tally[`then: ${said.replace(/\d+/g, 'N').slice(0, 90)}`] = (tally[`then: ${said.replace(/\d+/g, 'N').slice(0, 90)}`] ?? 0) + 1;
  if (!fine) { different++; if (wrong.length < 6) wrong.push(`${did.join(' + ')}: chronicle ${said || 'opened'}, log ${bytes.length} -> ${left.length}; tool exit ${run.status}, ${kept.length} kept, ${junk.length} aside; ${run.stdout.split('\n').slice(0, 2).join(' | ')} ${run.stderr.slice(-200)}`); }
}
console.log(`${CASES} logs, ${different} judged differently`); console.log(tally); for (const w of wrong) console.log(w);

if (process.argv[4] === 'small') process.exit(0);
// Damaged lengths in a large log: time and memory of the tool.
const measure = (name, path) => { const r = spawnSync('python3', ['-I', 'peak.py', path], { encoding: 'utf8' }); console.log(name, r.stdout.trim(), r.stderr.slice(-300)); };
const sparse = (name, first, size) => { const p = join(root, name), f = openSync(p, 'w'); writeSync(f, first, 0, first.length, 0); ftruncateSync(f, size); closeSync(f); return p; };
const damaged = record(newest + 5, noise(100)), good = record(newest + 1, noise(100)); damaged.writeUInt32LE(3 * 2 ** 30 - 1000, 45);
measure('a length of 3 GB in a log of 3 GB:', sparse('big', Buffer.concat([good, damaged]), 3 * 2 ** 30));
const heads = []; for (let i = 0; i < 100; i++) { const h = record(newest + 9, noise(4)); h.writeUInt32LE(100 * 2 ** 20, 45); heads.push(h); }
measure('100 false record starts of 100 MB each in a torn end of 200 MB:', sparse('many', Buffer.concat([good, damaged.subarray(0, 40), ...heads]), 200 * 2 ** 20));
// A damaged length of 1 GB, and behind the record's real end a whole record: nothing may be cut.
const mid = record(newest + 5, noise(100)); mid.writeUInt32LE(2 ** 30, 45);
measure('a length of 1 GB with a whole record behind it, log of 3 GB:', sparse('mid', Buffer.concat([good, mid, record(newest + 6, noise(100))]), 3 * 2 ** 30));
