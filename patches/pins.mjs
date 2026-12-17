// The reminder test finds its boundary in a run of its own. This runs it with the change and without, three times each, and says where the
// boundary fell and which kinds of target were reached. node pins.mjs WITH WITHOUT   (built context-managers)
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const [withDir, withoutDir] = process.argv.slice(2);
const text = readFileSync(join(withDir, 'dist/test/witnessed-identity-reminder.test.js'), 'utf8');
const loop = /^( *)(for \(const \[kind, count\] of Object\.entries\(seen\)\))/m;
if (!loop.test(text)) throw new Error('the test looks different');
const probe = text.replace(loop, "$1console.log('SEEN', JSON.stringify(seen), 'boundary', PIN, 'messages at', [...r.sequenceOf.values()].slice(0, 20).join(' '));\n$1$2");
let red = 0;
for (const [name, dir] of [['with', withDir], ['without', withoutDir]]) {
  writeFileSync(join(dir, 'dist/test/pins.test.js'), probe);
  for (let i = 0; i < 3; i++) {
    const out = spawnSync('node', ['dist/test/pins.test.js'], { cwd: dir, encoding: 'utf8' }).stdout;
    const fails = Number(/^# fail (\d+)/m.exec(out)?.[1] ?? -1);
    if (fails !== 0) { red++; console.log(out.split('\n').filter((l) => /not ok|error:/.test(l)).join('\n').slice(0, 1500)); }
    console.log(`${name}: ${fails} failed; ${/SEEN .*/.exec(out)?.[0] ?? 'nothing seen'}`);
  }
  writeFileSync(join(dir, 'dist/test/pins.test.js'), '');
}
process.exit(red ? 1 : 0);
