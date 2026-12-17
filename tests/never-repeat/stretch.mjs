// node stretch.mjs <folder with drive.mjs> <package A> <package B>: do both builds leave the same stretch of the log unsynced?
// The same lives on both. After every sync the size of the log is noted, and a library before fsync counts how often the log itself is synced.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const [at, ...builds] = process.argv.slice(2);
const { settings } = await import(join(at, 'life.mjs'));
const base = mkdtempSync(join(tmpdir(), 'stretch-'));
const live = (module, seed, wrap = []) => {
  const room = mkdtempSync(join(base, 'life-')), params = join(room, 'p.json'), acks = join(room, 'acks');
  writeFileSync(params, JSON.stringify({ module, store: join(room, 'store'), acks, config: settings('day', 'tiny', { seed, body: 'whole', crowd: 9000 }) }));
  const [command, ...args] = [...wrap, process.execPath, join(at, 'drive.mjs'), 'write', params];
  const one = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 1e9 });
  if (one.status !== 0) throw new Error(one.stderr.slice(0, 600));
  const syncs = readFileSync(acks, 'utf8').split('\n').filter(line => line[0] === 's').map(line => { const files = JSON.parse(line.slice(line.indexOf('{'))); return [Number(line.split(' ')[1]), files['records.log'][1], files['state.bin'][0]]; });
  return { syncs, room };
};
const all = builds.map(() => []);
let alike = 0, lives = 0;
for (let seed = 1; seed <= 24; seed++) {
  const [a, b] = builds.map((build, i) => { const { syncs } = live(build, seed); all[i].push(...syncs.slice(1).map((one, n) => ({ grew: one[1] - syncs[n][1], kept: one[2] === syncs[n][2] }))); return JSON.stringify(syncs.map(one => one.slice(0, 2))); });
  lives++; if (a === b) alike++; else console.log(`seed ${seed}: the log's sizes at the syncs differ`);
}
console.log(`${alike} of ${lives} lives: the log has the same size to the byte after every sync, in both builds`);
for (const [i, ones] of all.entries()) {
  const grew = ones.map(one => one.grew).sort((x, y) => x - y);
  console.log(`build ${i ? 'B' : 'A'}: ${ones.length} stretches between two syncs, median ${grew[grew.length >> 1]} bytes, longest ${grew.at(-1)}, over 4,000 bytes ${grew.filter(one => one > 4000).length}; state.bin left as it was at ${ones.filter(one => one.kept).length}`);
  const record = join(base, `record-${i}`);
  const { syncs } = live(builds[i], 1, ['env', `LD_PRELOAD=${process.env.COUNT}`, `SYNCLOG=${record}`]);
  const calls = readFileSync(record, 'utf8').split('\n');
  console.log(`build ${i ? 'B' : 'A'}: ${syncs.length} syncs asked for, the log itself was synced ${calls.filter(line => line.includes('records.log')).length} times, all files ${calls.filter(Boolean).length} times`);
}
