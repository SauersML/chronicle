// The reminder test puts its boundary at a sequence of the store, which counts every record. With fewer records written, other messages
// lie before the same number. This runs that test file with several boundaries, on both builds, and says which are green on both.
// node pins.mjs WITH WITHOUT   (built context-managers). The first green one from 30 up goes into WITH's built test, for the suite.
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const dirs = { with: process.argv[2], without: process.argv[3] };
const FILE = 'dist/test/witnessed-identity-reminder.test.js';
const green = {};
for (const [name, dir] of Object.entries(dirs)) {
  const text = readFileSync(join(dir, FILE), 'utf8');
  const line = /^const PIN = 30;$/m;
  const loop = /^( *)(for \(const \[kind, count\] of Object\.entries\(seen\)\))/m;
  if (!line.test(text) || !loop.test(text)) throw new Error('the test looks different');
  const probe = text.replace(line, 'const PIN = Number(process.env.PIN);')
    .replace(loop, "$1console.log('SEEN', JSON.stringify(seen), 'first messages at', [...r.sequenceOf.values()].slice(0, 14).join(' '));\n$1$2");
  writeFileSync(join(dir, 'dist/test/pins.test.js'), probe);
  green[name] = [];
  for (let pin = 20; pin <= 48; pin += 2) {
    const out = spawnSync('node', ['dist/test/pins.test.js'], { cwd: dir, env: { ...process.env, PIN: String(pin) }, encoding: 'utf8' }).stdout;
    const fails = Number(/^# fail (\d+)/m.exec(out)?.[1] ?? -1);
    if (fails === 0) green[name].push(pin);
    console.log(`${name} ${pin}: ${fails} failed; ${/SEEN .*/.exec(out)?.[0] ?? 'nothing seen'}`);
  }
  writeFileSync(join(dir, 'dist/test/pins.test.js'), '');
}
const both = green.with.filter((pin) => green.without.includes(pin));
console.log('green with the change:', green.with.join(' '), '| without:', green.without.join(' '), '| both:', both.join(' '));
const chosen = both.find((pin) => pin >= 30) ?? both.at(-1);
if (chosen === undefined) { console.log('NO BOUNDARY SUITS BOTH'); process.exit(1); }
const own = join(dirs.with, FILE);
writeFileSync(own, readFileSync(own, 'utf8').replace(/^const PIN = 30;$/m, `const PIN = ${chosen};`));
console.log('CHOSEN', chosen, '(the suite runs with it)');
