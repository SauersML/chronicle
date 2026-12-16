// Does memory climb over an hour of ordinary work with a sync every second? macOS, one case per process, made-up data.
// Mode 'steady': four changes a second (three to a small state, one that is a message in every third second), then a sync.
// Rule, set before any numbers. Three machines: 65 minutes on the build with #99, then 20 minutes on 0.6.0 as a control.
//   "climb"      = the footprint rises by 1.5 GB or more within 80 seconds.
//   "holds"      = on all three machines the build with #99 has no climb in 65 minutes and ends less than 1 GB above its value before the first
//                  sync. It saves right after the open; it has to save again in that time, or the hour doesn't count.
//   "sensitive"  = 0.6.0 has at least one climb in its 20 minutes, on two of three machines. If not, the test says little about climbs.
import { JsStore } from '@animalabs/chronicle'
import { dlopen } from 'bun:ffi'
import { statSync } from 'node:fs'
const [, , mode, path] = process.argv, N = 270_000, ID = 'messages', F = 14
const size = (f) => { try { return statSync(path + '/' + f).size / 1e6 } catch { return 0 } }
if (mode === 'build') {
  const st = JsStore.create({ path }); st.registerState({ id: ID, strategy: 'append_log' })
  const item = (i) => { const o = { id: 'm' + i, timestamp: 1.79e12 + i }; for (let f = 0; f < F; f++) o['f' + f] = `c-${f}-${(i * 2654435761 % 4294967296).toString(16)}-abcdefghijkl`; return o }
  for (let i = 0; i < N; i += 3000) st.appendManyToStateJson(ID, Array.from({ length: 3000 }, (_, k) => item(i + k)))
  for (let f = 0; f < F && size('state-indexes.bin') < 125; f++) { st.registerStateFieldIndex(ID, '/f' + f, 'string'); st.sync(); console.log('fields', f + 1, 'state-indexes.bin', size('state-indexes.bin').toFixed(1), 'MB, state.bin', size('state.bin').toFixed(1), 'MB') }
  if (size('state-indexes.bin') < 100) throw new Error('index file too small for this test')
  st.close(); process.exit(0)
}
const mac = process.platform === 'darwin', SECS = Number(process.env.SECS ?? 120) // Linux only checks that the script works; RSS there
const sys = mac && dlopen('/usr/lib/libSystem.B.dylib', { proc_pid_rusage: { args: ['i32', 'i32', 'ptr'], returns: 'i32' } }).symbols
const buf = new BigUint64Array(64), GB = 2 ** 30
const now = () => { if (!mac) { const c = process.cpuUsage(); return { foot: process.memoryUsage().rss, wrote: 0, cpu: (c.user + c.system) / 1e6 } } if (sys.proc_pid_rusage(process.pid, 4, buf)) throw new Error('rusage'); const c = process.cpuUsage(); return { foot: Number(buf[9]), wrote: Number(buf[19]), cpu: (c.user + c.system) / 1e6 } }
const st = JsStore.open({ path }); if (mode === 'steady') st.registerState({ id: 'small', strategy: 'snapshot' })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
await sleep(5000); const a = now(), series = []; let n = 0, ms = 0, peak = a.foot, saved = statSync(path + '/state-indexes.bin').ino, saves = 0
const timer = setInterval(() => {
  if (mode === 'one-append') st.appendToStateJson(ID, { id: 'x' + n, timestamp: 1.8e12 + n, f0: 'c' + n })
  if (mode === 'steady') {
    for (let k = 0; k < 3; k++) st.setStateJson('small', { n, k, text: 'x'.repeat(200) })
    if (n % 3 === 0) st.appendToStateJson(ID, { id: 'x' + n, timestamp: 1.8e12 + n, f0: 'c' + n, text: 'y'.repeat(2000) })
    else st.setStateJson('small', { n, k: 3 })
    const m = statSync(path + '/state-indexes.bin'); if (m.ino !== saved) { saved = m.ino; saves++ }
  }
  if (mode !== 'no-sync') { const t = performance.now(); st.sync(); ms += performance.now() - t }
  n++; const x = now(); peak = Math.max(peak, x.foot); series.push((x.foot / GB).toFixed(2))
}, 1000)
await sleep(SECS * 1000); clearInterval(timer); const b = now()
console.log(`RESULT ${process.env.BUILD} ${mode} | before ${(a.foot / GB).toFixed(2)} peak ${(peak / GB).toFixed(2)} end ${(b.foot / GB).toFixed(2)} GB | ${n} ticks, ${(ms / Math.max(n, 1)).toFixed(0)} ms per sync, CPU ${((b.cpu - a.cpu) / n).toFixed(3)} s per tick | wrote ${((b.wrote - a.wrote) / 1e6).toFixed(0)} MB`)
const every = mode === 'steady' ? 30 : 5
console.log(`  every ${every}th second, GB:`, series.filter((_, i) => i % every === 0).join(' '))
if (mode === 'steady') { // the climbs, counted once each: the next one starts after the last one's top
  const g = series.map(Number), climbs = []; let from = 0
  for (let i = 1; i < g.length; i++) { const w = g.slice(Math.max(from, i - 80), i); const low = Math.min(...w); if (w.length && g[i] - low >= 1.5) { climbs.push(`${(g[i] - low).toFixed(1)} GB at ${i} s`); from = i } }
  console.log(`VERDICT ${process.env.BUILD} | climbs of 1.5 GB within 80 s: ${climbs.length} [${climbs.slice(0, 12).join(', ')}] | end minus start ${((b.foot - a.foot) / GB).toFixed(2)} GB | state-indexes.bin saved anew ${saves} times | ${(series.length / 60).toFixed(0)} minutes of ticks`)
}
if (mode === 'unchanged') console.log(Bun.spawnSync(['sudo', 'footprint', String(process.pid)]).stdout.toString().split('\n').slice(4, 14).join('\n'))
st.close()
