// Which tests ran? Runs the whole suite of several built context-managers and compares the names, file by file.
// node names.mjs NAME=DIR NAME=DIR ...   The first one is what the others are compared with.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const runs = process.argv.slice(2).map((a) => a.split('='));
const seen = {};
for (const [name, dir] of runs) {
  const log = resolve(`names-${name}.log`);
  const { status } = spawnSync('bash', ['-c', `bash scripts/test-each-file.sh > "${log}" 2>&1`], { cwd: dir });
  const files = new Map();
  let file = null;
  for (const line of readFileSync(log, 'utf8').split('\n')) {
    const head = /^== (dist\/test\/\S+)$/.exec(line);
    if (head) { files.set(head[1], (file = { names: [], counted: [], failed: [] })); continue; }
    if (!file) continue;
    const test = /^( *)(not )?ok \d+ - (.*)$/.exec(line);
    if (test) { file.names.push(`${test[1].length / 4}: ${test[3]}`); if (test[2]) file.failed.push(test[3]); }
    const counted = /^# tests (\d+)/.exec(line);
    if (counted) file.counted.push(Number(counted[1]));
  }
  seen[name] = files;
  const sum = [...files.values()].flatMap((f) => f.counted).reduce((a, b) => a + b, 0);
  console.log(`${name}: exit ${status}, ${files.size} files, "# tests" adds up to ${sum}; ${[...files.values()].flatMap((f) => f.failed).length} not ok`);
  for (const [path, f] of files) if (f.counted.length !== 1) console.log(`  ${path}: ${f.counted.length} lines "# tests": ${f.counted.join(' ')}`);
  writeFileSync(`names-${name}.json`, JSON.stringify([...files]));
}
const minus = (a, b) => { const left = [...b]; return a.filter((x) => { const i = left.indexOf(x); if (i < 0) return true; left.splice(i, 1); return false; }); };
const [first, ...others] = runs.map(([name]) => name);
for (const other of others) {
  console.log(`\n${other} against ${first}`);
  for (const path of new Set([...seen[first].keys(), ...seen[other].keys()])) {
    const [a, b] = [seen[first].get(path), seen[other].get(path)];
    if (!a || !b) { console.log(`  ${path}: only in ${a ? first : other}, tests ${(a ?? b).counted.join(' ')}`); continue; }
    const [only, extra] = [minus(a.names, b.names), minus(b.names, a.names)];
    if (only.length === 0 && extra.length === 0 && a.counted.join() === b.counted.join()) continue;
    console.log(`  ${path}: "# tests" ${a.counted.join(' ')} in ${first}, ${b.counted.join(' ')} in ${other}`);
    for (const name of only.slice(0, 25)) console.log(`    only in ${first}: ${name.slice(0, 200)}`);
    for (const name of extra.slice(0, 25)) console.log(`    only in ${other}: ${name.slice(0, 200)}`);
  }
}
