// digest.mjs <build> <dir> <label>: which slots differ from the last digest of this store.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { load, out, slots, diff } from './lib.mjs';
const [build, dir, label] = process.argv.slice(2);
const L = await load(build), store = L.JsStore.open({ path: dir }), now = slots(store), f = `${dir}.digest`;
if (existsSync(f)) out(`recipe | slots that differ ${label}`, diff(JSON.parse(readFileSync(f, 'utf8')), now)); else out('recipe | slots before', String(Object.keys(now).length));
writeFileSync(f, JSON.stringify(now)); store.close();
