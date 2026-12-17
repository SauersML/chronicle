// The conversion where a design has none of its own: the first open, sync and close by the new package.
//   node first-open.mjs <package> <store>
import { createRequire } from 'node:module';
const { JsStore } = createRequire(import.meta.url)(process.argv[2]);
const store = JsStore.open({ path: process.argv[3] });
store.sync();
store.close();
