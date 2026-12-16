// again.mjs PACKAGE/index.js STORE write|check     entries one by one, each saved before it is said to be there; goes on where the store ends
import { createRequire } from 'node:module'
import { writeSync } from 'node:fs'
const [, , pkg, path, what] = process.argv, { JsStore } = createRequire(import.meta.url)(pkg), F = 6
const item = (i) => { const o = { i }; for (let f = 0; f < F; f++) o['f' + f] = `v-${f}-${i}-abcdefghijklmnop`; return o }
if (what === 'write') {
  const st = JsStore.openOrCreate({ path })
  try { st.registerState({ id: 'm', strategy: 'append_log' }) } catch {}
  let n = st.getStateLen('m') ?? 0
  if (!n) { st.appendManyToStateJson('m', Array.from({ length: 4000 }, (_, i) => item(i))); n = 4000 }
  for (let f = 0; f < F; f++) st.registerStateFieldIndex('m', '/f' + f, 'string')      // as the hosts do at every start
  st.sync(); writeSync(1, n + '\n')
  for (; ; n++) { st.appendToStateJson('m', item(n)); st.sync(); writeSync(1, n + 1 + '\n') }
}
const st = JsStore.open({ path }), all = JSON.parse(st.getState('m').toString())
let wrong = 0; all.forEach((g, i) => { if (JSON.stringify(g) !== JSON.stringify(item(i))) wrong++ })
const at = st.queryStateIndexEq('m', '/f3', item(all.length - 1).f3, {})
console.log(JSON.stringify({ n: all.length, wrong, index: at === null ? 'none' : at.length === 1 && at[0] === all.length - 1 })); st.close()
