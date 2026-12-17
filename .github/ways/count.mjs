import { createHash } from 'node:crypto';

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
export function pieces(aim, lists = false) {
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
