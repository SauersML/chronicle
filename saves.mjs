// Does a sync every second, with nothing changed, raise a process's memory? macOS only, one case per process.
// Rule, set before any numbers. 0.6.0 against the build with #99, three machines, two minutes per case:
//   "piles up"  = on 0.6.0 'unchanged' the footprint rises by 1 GB or more above its value before the first sync, on at least two machines,
//                 and stays under 0.3 GB on 'no-sync'. Anything less: saves are not shown to cause the climbs.
//   "costs CPU" = 'unchanged' uses 0.1 s or more of CPU per sync above 'no-sync'.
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
const st = JsStore.open({ path }), sleep = (ms) => new Promise((r) => setTimeout(r, ms))
await sleep(5000); const a = now(), series = []; let n = 0, ms = 0, peak = a.foot
const timer = setInterval(() => {
  if (mode === 'one-append') st.appendToStateJson(ID, { id: 'x' + n, timestamp: 1.8e12 + n, f0: 'c' + n })
  if (mode !== 'no-sync') { const t = performance.now(); st.sync(); ms += performance.now() - t }
  n++; const x = now(); peak = Math.max(peak, x.foot); series.push((x.foot / GB).toFixed(2))
}, 1000)
await sleep(SECS * 1000); clearInterval(timer); const b = now()
console.log(`RESULT ${process.env.BUILD} ${mode} | before ${(a.foot / GB).toFixed(2)} peak ${(peak / GB).toFixed(2)} end ${(b.foot / GB).toFixed(2)} GB | ${n} ticks, ${(ms / Math.max(n, 1)).toFixed(0)} ms per sync, CPU ${((b.cpu - a.cpu) / n).toFixed(3)} s per tick | wrote ${((b.wrote - a.wrote) / 1e6).toFixed(0)} MB`)
console.log('  every 5th second, GB:', series.filter((_, i) => i % 5 === 0).join(' '))
if (mode === 'unchanged') console.log(Bun.spawnSync(['sudo', 'footprint', String(process.pid)]).stdout.toString().split('\n').slice(4, 14).join('\n'))
st.close()
