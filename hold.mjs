import { writeFileSync } from 'node:fs';
import { load, openOn } from './lib.mjs';
const [build, dir] = process.argv.slice(2);
const L = await load(build), store = L.JsStore.open({ path: dir }); await openOn(L, store, 'agents/wren');
writeFileSync(`${dir}.held`, ''); setTimeout(() => { store.close(); process.exit(0); }, 6000);
