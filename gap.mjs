// How long does an open take after a crash, when the state files are as far behind the log as this build lets them get? Made-up data.
// The list and the files are as large as on a long-lived agent: 270,000 messages (about 139 MB), field indexes of about 125 MB (`saves.mjs build`).
//   gap.mjs fill STORE   opens, syncs, then writes 900 messages and 8,000 changes of a small state with a sync after every 50, and dies by SIGKILL.
//                        0.6.0 saves its files at each sync. The build with fewer saves waits for 64 MiB of log or 10,000 changes, so here it saves none.
//   gap.mjs open STORE   opens, registers the field indexes as an agent does at its start, syncs, checks, and closes.
// Said before any numbers: compared are the middles of five rounds, "opens after a crash" and "opens after a close", each for both builds.
//   A wrong count, a missing message or an index that doesn't find the newest message is a failure, not a time.
import { JsStore } from '@animalabs/chronicle'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
const [, , mode, path] = process.argv, ID = 'messages', N = 270_000, FIELDS = Number(process.env.FIELDS), B = process.env.BUILD
const size = (f) => statSync(path + '/' + f).size / 1e6, ino = () => statSync(path + '/state-indexes.bin').ino
const register = (st) => { for (let f = 0; f < FIELDS; f++) st.registerStateFieldIndex(ID, '/f' + f, 'string') }
if (mode === 'fill') {
  const st = JsStore.open({ path }); register(st); st.registerState({ id: 'small', strategy: 'snapshot' })
  const had = st.getStateLen(ID); st.sync(); let saved = ino(), at = size('records.log'), saves = 0
  const did = () => { st.sync(); if (ino() !== saved) { saved = ino(); at = size('records.log'); saves++ } }
  for (let i = 0; i < 8900; i++) {
    if (i % 10 === 5 && i / 10 < 900) { const k = had + Math.floor(i / 10), o = { id: 'm' + k, timestamp: 1.8e12 + k, text: 'y'.repeat(2000) }; for (let f = 0; f < 14; f++) o['f' + f] = `new-${f}-${k}`; st.appendToStateJson(ID, o) }
    else st.setStateJson('small', { i, text: 'x'.repeat(6500) })
    if (i % 50 === 49) did()
  }
  const len = st.getStateLen(ID)
  writeFileSync(path + '.json', JSON.stringify({ len }))
  console.log(`FILL ${B} | ${len - had} messages more, log ${size('records.log').toFixed(0)} MB, files saved ${saves} times, now ${(size('records.log') - at).toFixed(1)} MB of log behind`)
  process.kill(process.pid, 'SIGKILL')
}
const want = JSON.parse(readFileSync(path + '.json', 'utf8')).len, t = [performance.now()], tick = () => t.push(performance.now())
const st = JsStore.open({ path }); tick()
register(st); tick()
st.sync(); tick()
const len = st.getStateLen(ID), last = want - 1, found = st.queryStateIndexEq(ID, '/f0', `new-0-${last}`, {})
if (len !== want) throw new Error(`length ${len}, not ${want}`)
if (!JSON.stringify(found).includes(String(last))) throw new Error(`the index doesn't find the newest message: ${JSON.stringify(found).slice(0, 200)}`)
const old = st.queryStateIndexEq(ID, '/f1', `c-1-${(5 * 2654435761 % 4294967296).toString(16)}-abcdefghijkl`, {})
if (!JSON.stringify(old).includes('5')) throw new Error('the index lost an old message')
const s = t.slice(1).map((x, i) => (x - t[i]) / 1000)
console.log(`OPEN ${B} ${process.env.AFTER} | open ${s[0].toFixed(2)} s, field indexes ${s[1].toFixed(2)} s, first sync ${s[2].toFixed(2)} s, together ${(s[0] + s[1] + s[2]).toFixed(2)} s | most memory ${(process.resourceUsage().maxRSS / (process.platform === 'darwin' ? 2 ** 30 : 2 ** 20)).toFixed(2)} GB`)
st.close()
