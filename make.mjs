// make.mjs PACKAGE/index.js STORE kill|close|slow     the same made-up life in a store, whichever build writes it
// 600 rounds with branches, then 3000 on one branch. slow: a pause in every round, and it goes on until it is killed.
import { createRequire } from 'node:module'
import { statSync, writeFileSync, writeSync } from 'node:fs'
const [, , pkg, path, end] = process.argv, { JsStore } = createRequire(import.meta.url)(pkg)
const st = JsStore.openOrCreate({ path }), N = 4000, F = 6
const item = (i) => { const o = { i }; for (let f = 0; f < F; f++) o['f' + f] = `v-${f}-${i}-abcdefghijklmnop`; return o }
const buf = (x) => Buffer.from(JSON.stringify(x))
st.registerState({ id: 'messages', strategy: 'append_log', deltaSnapshotEvery: 50, fullSnapshotEvery: 20 })
st.registerState({ id: 'summaries', strategy: 'append_log' })
st.registerState({ id: 'small', strategy: 'snapshot' })
st.registerState({ id: 'files', strategy: 'tree' })
st.appendManyToStateJson('messages', Array.from({ length: N }, (_, i) => item(i)))
for (let f = 0; f < F; f++) st.registerStateFieldIndex('messages', '/f' + f, 'string')
st.setStateJson('summaries', Array.from({ length: 200 }, (_, i) => ({ i, text: 'summary ' + i })))
st.sync()
const names = ['state.bin', 'state-indexes.bin'], ino = () => names.map((n) => statSync(`${path}/${n}`).ino).join()
let was = ino(), saves = 0, last = null, n = N
const step = (i) => {
  const k = i % 10
  if (k < 5) st.appendToStateJson('messages', item(n++))
  else if (k === 5) st.editStateItem('messages', (16 * i) % 3500, buf({ ...item((16 * i) % 3500), edited: i }))
  else if (k === 6) st.redactStateItems('messages', (7 * i) % 3500, (7 * i) % 3500 + 1)
  else if (k === 7) st.setStateJson('small', { i, text: 'x'.repeat(i % 100) })
  else if (k === 8 && i % 600 > 550) st.setStateJson('summaries', Array.from({ length: 200 + i % 100 }, (_, j) => ({ i: j, text: 'summary ' + j + (j % 9 ? '' : ' again ' + i) })))
  else {
    const h = st.storeBlob(Buffer.from('a made-up file ' + i % 200), 'text/plain')
    st.treeSet('files', `dir/${i % 40}.txt`, { blobHash: h, size: 18, mode: 420 })
    const r = st.appendJsonWithLinks('note', { i }, { causedBy: last ? [last] : [], linkedTo: [] }); last = r.id
  }
}
const pause = new Int32Array(new SharedArrayBuffer(4))
for (let i = 1; i <= 3600 || end === 'slow'; i++) {
  if (i === 100) st.createBranch('side', null)
  if (i > 100 && i <= 600 && i % 25 === 0) { st.switchBranch('side'); st.appendToStateJson('messages', { side: i }); st.setStateJson('small', { side: i }); st.switchBranch('main') }
  if (i === 200) st.createBranchAt('past', 'main', st.currentSequence() - 40)
  step(i); st.sync()
  const now = ino(); if (now !== was) { saves++; was = now }
  if (end === 'slow') { writeSync(1, `${i} ${n}\n`); if (i > 600) Atomics.wait(pause, 0, 0, 2) }
}
writeFileSync(path + '.saves', `${saves}`)
console.log(`${path.split('/').pop()}: 3600 rounds with a save each; a state file was written again in ${saves} of them; state files ${names.map((n) => statSync(`${path}/${n}`).size)} bytes`)
if (end === 'close') st.close(); else process.kill(process.pid, 'SIGKILL')
