// What a damaged store has really lost: worked out from the log as it was written, without a build and without the tool under test.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { crc32 } from 'node:zlib';

/** MessagePack as branches.bin uses it: whole numbers, text, lists, maps, nil, true and false. */
function unpack(data, spot = { at: 0 }) {
  const kind = data[spot.at++], number = size => { let n = 0; for (let i = 0; i < size; i++) n = n * 256 + data[spot.at++]; return n; };
  const many = (low, mask, wide) => (kind & ~mask & 0xff) === low ? kind & mask : wide[kind] ? number(wide[kind]) : null;
  if (kind < 0x80) return kind;
  if (kind === 0xc0) return null;
  if (kind === 0xc2 || kind === 0xc3) return kind === 0xc3;
  if (kind >= 0xcc && kind <= 0xcf) return number(1 << (kind & 3));
  const text = many(0xa0, 0x1f, { 0xd9: 1, 0xda: 2, 0xdb: 4 });
  if (text !== null) { spot.at += text; return data.toString('utf8', spot.at - text, spot.at); }
  const list = many(0x90, 0x0f, { 0xdc: 2, 0xdd: 4 });
  if (list !== null) return Array.from({ length: list }, () => unpack(data, spot));
  const pairs = many(0x80, 0x0f, { 0xde: 2, 0xdf: 4 });
  if (pairs !== null) return Array.from({ length: pairs }, () => [unpack(data, spot), unpack(data, spot)]);
  throw new Error(`branches.bin holds the kind ${kind.toString(16)}`);
}
/** branches.bin in one fixed order: a store writes its branches in whatever order its memory holds them, so equal ones differ in bytes. */
export function inOrder(data) {
  const long = Number(data.readBigUInt64LE(13)), sorted = value => Array.isArray(value) ? JSON.stringify(value.map(sorted).sort()) : JSON.stringify(value);
  const [branches, names, next] = unpack(data.subarray(21, 21 + long));
  return Buffer.from([data.toString('hex', 0, 13), sorted(branches.map(([id, one]) => [id, JSON.stringify(one)])), sorted(names.map(one => JSON.stringify(one))), next, data.toString('hex', 21 + long)].join('\n'));
}
/** What branches.bin counts: each branch's newest number, and where it left its parent. Null without the file. */
export function counted(store) {
  const path = join(store, 'branches.bin');
  return existsSync(path) ? new Map(unpack(readFileSync(path).subarray(21))[0].map(([id, one]) => [id, { name: one[1], head: one[2], base: one[4] ?? 0 }])) : null;
}
/**
 * The whole records from the front up to the first that isn't one: the frame, and the checksum. The releases take it over the content.
 * Where byte 5 is 1 it covers everything before it, the header too (`sealed`). Behind the first of these all are of that kind. Before
 * it, a record that only fits the older rule is one with a damaged byte 5,
 * unless it is empty and zeros follow: then it is the front of a newer one.
 */
export function walk(log) {
  const all = [];
  let from = 0, newer = false;
  while (from + 40 <= log.length && log.toString('latin1', from, from + 5) === 'REC\0\x01') {
    const named = from + 40 + log.readUInt16LE(from + 38);
    if (named + 5 > log.length) break;
    const length = log.readUInt32LE(named + 1);
    let end = named + 5 + length;
    for (let list = 0; list < 2 && end !== null; list++) end = end + 2 <= log.length ? end + 2 + 8 * log.readUInt16LE(end) : null;
    if (end === null || end + 4 > log.length) break;
    const checksum = log.readUInt32LE(end), sealed = log[from + 5] === 1 && crc32(log.subarray(from, end)) === checksum;
    if (!sealed && (newer || crc32(log.subarray(named + 5, named + 5 + length)) !== checksum)) break;
    if (!sealed && log[from + 5] === 1 && !length && !log[end + 4]) break;
    newer ||= sealed;
    all.push({ at: from, named, end: end + 4, id: Number(log.readBigUInt64LE(from + 6)), sequence: Number(log.readBigUInt64LE(from + 14)), branch: Number(log.readBigUInt64LE(from + 22)), sealed, empty: !length, shell: !length && log[named] < 2 });
    from = end + 4;
  }
  return all;
}
/** The state change that branches.bin names behind its index while state.bin waits, and whether the log's whole records reach it. */
export function change(path) {
  const data = bytes(path, 'branches.bin'), at = data.length >= 21 ? 21 + Number(data.readBigUInt64LE(13)) : 0;
  if (!at || data.length !== at + 16) return null;
  const [branch, sequence] = [at, at + 8].map(spot => Number(data.readBigUInt64LE(spot)));
  return { branch, sequence, there: walk(bytes(path, 'records.log')).some(one => one.branch === branch && one.sequence >= sequence) };
}
/**
 * What a sync that only flushes the log says of it behind the end of branches.bin: how many records it holds, the newest one's number, and that
 * of the newest state change. The log was synced first, so a power cut may leave these bytes old, torn or not at all, but never ahead of it (`more`).
 */
export function held(path) {
  const data = bytes(path, 'branches.bin'), at = data.length >= 21 ? 21 + Number(data.readBigUInt64LE(13)) : 0, after = data.subarray(at);
  // With a state.journal, a mark of 32 bytes comes first: how far the state files have to go.
  const rest = after.toString('latin1', 0, 4) === 'SJB\0' ? after.subarray(32) : after;
  if (!at || !rest.length || rest.length === 16) return null;
  if (rest.length !== 32 || rest.toString('latin1', 0, 4) !== 'HLD\0' || crc32(rest.subarray(0, 28)) !== rest.readUInt32LE(28)) return { whole: false };
  const [records, newest, change] = [4, 12, 20].map(spot => Number(rest.readBigUInt64LE(spot))), all = walk(bytes(path, 'records.log')), last = all.reduce((most, one) => Math.max(most, one.id), 0);
  return { whole: true, records, newest, change, more: all.length < records || last < Math.max(newest, change) };
}
/** One file of a store, or nothing. */
export const bytes = (path, name) => (existsSync(join(path, name)) ? readFileSync(join(path, name)) : Buffer.alloc(0));
/** How a record begins whose checksum covers its header too. */
export const SEALED = Buffer.from('REC\0\x01\x01', 'latin1');
/** Before anybody opens it: does the MANIFEST name the newer kind of record, and what of the first one is there? */
export function kind(path) {
  const manifest = bytes(path, 'MANIFEST'), log = bytes(path, 'records.log'), whole = walk(log), end = whole.at(-1)?.end ?? 0;
  return { named: manifest.length >= 13 && manifest[4] === 2 && Boolean(manifest.readBigUInt64LE(5) & 32n), some: log.includes(SEALED), whole: whole.some(record => record.sealed),
    torn: log.subarray(end, end + SEALED.length).equals(SEALED) ? log.length - end : 0 };
}
/** Which of these records of the log as written are gone from what is left: not reached any more, or only their empty front is there, which is shorter. */
export function gone(records, written, left) {
  const now = new Map(walk(left).map(one => [one.at, one]));
  return records.filter(one => { const there = now.get(one.at); return !there || there.end !== one.end; });
}
/** An empty record at the very end can have been meant like that or be the front of another one. Then a tool may say that it doesn't know. */
export function unclear(left) { const last = walk(left).at(-1); return Boolean(last?.empty) && (!last.shell || last.end === left.length); }
/** Every file of a store, as it is. */
export const print = store => readdirSync(store, { recursive: true }).sort().map(name => { const path = join(store, name), is = statSync(path); return `${name} ${is.mtimeMs} ${is.size} ${is.isFile() ? createHash('sha1').update(readFileSync(path)).digest('hex') : ''}`; }).join('\n');
/** Asks the tool, and sees to it that it left everything alone. */
export function ask(tool, store) {
  const before = print(store), one = spawnSync('python3', ['-I', tool, store], { encoding: 'utf8' }), text = one.stdout.trim().replaceAll(store, 'STORE');
  const says = one.status === 0 && text.startsWith('NOTHING MISSING') ? 0 : one.status === 1 && /^((AT LEAST )?\d+ )?RECORDS? MISSING/.test(text) ? 1 : one.status === 2 && text.startsWith("DON'T KNOW") ? 2 : `exit code ${one.status} with ${JSON.stringify((text || one.stderr.trim().split('\n').at(-1)).slice(0, 200))}`;
  return { says, number: Number(/^(?:AT LEAST )?(\d+) RECORDS? MISSING/.exec(text)?.[1] ?? NaN), least: text.startsWith('AT LEAST '), text: text.replaceAll('\n', ' / ').slice(0, 500), changed: print(store) !== before };
}
/** The number must be exact. If the last record that is left can't be judged, it may be one short, and has to say "at least" then. */
export const counts = (said, lost, maybe) => said.number === lost ? 'exact' : said.number === lost - 1 && maybe ? (said.least ? 'at least' : 'one short without saying so') : 'wrong';
export const ANSWERS = ['NOTHING MISSING', 'MISSING', "DON'T KNOW"];
