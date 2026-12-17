// Does memory climb over an hour of ordinary work with a sync every second? macOS, one case per process, made-up data.
// Mode 'steady': four changes a second (three to a small state, one that is a message in every third second), then a sync.
// Rule, set before any numbers. Three machines: 65 minutes on the build with #99, then 20 minutes on 0.6.0 as a control.
//   "climb"      = the footprint rises by 1.5 GB or more within 80 seconds.
//   "holds"      = on all three machines the build with #99 has no climb in 65 minutes and ends less than 1 GB above its value before the first
//                  sync. It saves right after the open; it has to save again in that time, or the hour doesn't count.
//   "sensitive"  = 0.6.0 has at least one climb in its 20 minutes, on two of three machines. If not, the test says little about climbs.
// Mode 'copy': the same work for four minutes, on a store whose message list is about to be written out in full once more (its 1000th
// append), or has just been. In the hour on macOS 26 the one climb of 2.0 GB came at tick 2727: 90 appends of the build + 910 = 1000.
// Rule, set before any numbers:
//   "it is the copy" = on all three machines the new build rises by 1 GB or more within 80 s of the copy, and never by 1 GB in 80 s on
//                      the store that has the copy behind it.
//   "not new"        = 0.6.0 writes the same copy at the same tick (log growth within 1%). Its own climbs hide what the copy adds.
//   "today's too"    = without any sync, where 0.6.0 has no climbs of its own, 0.6.0 rises by 1 GB or more within 80 s of the copy on all
//                      three machines. The new build's rise without syncs is printed next to it; more than a quarter above 0.6.0's in the
//                      middle of the three machines would mean that the build adds something to the copy.
//   This doesn't turn the hour's result into a pass. MallocLargeCache=0 is only reported.
// Mode 'hour': the same work for an hour with MallocLargeCache=0 and a list of about 450 MB, both builds at the same time on one Mac. The list is
// written out in full once, after about half an hour. Rule, set before any numbers:
//   "good" = the new build's peak is at most a quarter above that of 0.6.0, and it doesn't keep climbing: in the stretch before the copy (from minute
//            5 on) and in the stretch after it (from 5 minutes after it on) the median of the last five minutes is at most 0.10 GB above
//            the median of the first five.
// The rule once more, fixed on 17 December before any of its runs: the limits stay, every case runs five times for both builds on each of two Macs, in
// alternating order, and the middle one of the five counts. There is no sixth run. The run of that morning (one each: 0.54 against 0.41 GB) doesn't count towards it.
//   a. MallocLargeCache=0, with and without a full copy: the new build's peak is at most 1.25 times that of 0.6.0 and at most 1 GB.
//   b. without a full copy, with MallocLargeCache=0 and without: the new build's peak is at most 0.10 GB above its start.
// Mode 'why': does the new build hold on to memory that 0.6.0 gives back before the copy, or is it only when it is given back? The same work as 'copy',
// MallocLargeCache=0. With RELIEF=1 the garbage collector runs and every malloc zone gives back its free pages at tick 120 and again at tick 165.
// Said before any numbers, for both looks after that (ticks 122 and 167), in both rounds:
//   "only the moment" = the two builds are at most 0.05 GB apart.
//   "holds on"        = the new build is more than 0.05 GB above 0.6.0.
import { JsStore } from '@animalabs/chronicle'
import { dlopen } from 'bun:ffi'
import { appendFileSync, readFileSync, statSync } from 'node:fs'
const [, , mode, path] = process.argv, N = 270_000, ID = 'messages', F = 14, TEXT = Number(process.env.TEXT ?? 0)
if (mode === 'judge') { // path: the new build's lines; next argument: those of 0.6.0
  const last = (f) => JSON.parse(readFileSync(f, 'utf8').split('\n').filter((l) => l.startsWith('{')).at(-1)), a = last(path), b = last(process.argv[4])
  const med = (x) => x.toSorted((p, q) => p - q)[x.length >> 1]
  for (const [name, r] of [['new', a], ['0.6.0', b]]) {
    const g = r.series, at = r.copy < 0 ? g.length : r.copy, cut = (from, to) => (to - from < 600 ? null : med(g.slice(to - 300, to)) - med(g.slice(from, from + 300)))
    r.climb = [cut(300, at), r.copy < 0 ? null : cut(at + 300, g.length)]
    console.log(`HOUR ${name} | ${r.done ? 'finished' : 'so far'} ${g.length} ticks | before ${r.before} peak ${Math.max(...g)} now ${g.at(-1)} GB | full copy at tick ${r.copy}, +${r.copyMB} MB, highest in the 80 s after it ${r.copy < 0 ? '-' : Math.max(...g.slice(at, at + 80))} | climb before it ${r.climb[0]?.toFixed(2) ?? 'too short'}, after it ${r.climb[1]?.toFixed(2) ?? 'too short'} GB | wrote ${r.wrote} MB`)
  }
  const pa = Math.max(...a.series), pb = Math.max(...b.series), known = a.climb.every((x) => x !== null), up = a.climb.some((x) => x > 0.1)
  console.log(`RULE | peak ${(100 * (pa / pb - 1)).toFixed(0)}% against 0.6.0: ${pa <= pb * 1.25 ? 'ok' : 'MISSED'} | keeps climbing: ${up ? 'YES, MISSED' : known ? 'no' : 'not known yet'} | ${a.done && b.done && known && a.copyMB > 400 ? (pa <= pb * 1.25 && !up ? 'GOOD' : 'NOT GOOD') : 'not finished'}`)
  process.exit(0)
}
const size = (f) => { try { return statSync(path + '/' + f).size / 1e6 } catch { return 0 } }
if (mode === 'build') {
  const st = JsStore.create({ path }); st.registerState({ id: ID, strategy: 'append_log' })
  const item = (i) => { const o = { id: 'm' + i, timestamp: 1.79e12 + i }; for (let f = 0; f < F; f++) o['f' + f] = `c-${f}-${(i * 2654435761 % 4294967296).toString(16)}-abcdefghijkl`; if (TEXT) o.text = `${(i * 2654435761 % 4294967296).toString(16)} made up `.repeat(Math.ceil(TEXT / 17)).slice(0, TEXT); return o }
  for (let i = 0; i < N; i += 3000) st.appendManyToStateJson(ID, Array.from({ length: 3000 }, (_, k) => item(i + k)))
  for (let i = 0; i < Number(process.env.PRE ?? 0); i++) st.appendToStateJson(ID, item(N + i))
  for (let f = 0; f < F && size('state-indexes.bin') < 125; f++) { st.registerStateFieldIndex(ID, '/f' + f, 'string'); st.sync(); console.log('fields', f + 1, 'state-indexes.bin', size('state-indexes.bin').toFixed(1), 'MB, state.bin', size('state.bin').toFixed(1), 'MB') }
  if (size('state-indexes.bin') < 100) throw new Error('index file too small for this test')
  st.close(); process.exit(0)
}
const mac = process.platform === 'darwin', SECS = Number(process.env.SECS ?? 120) // Linux only checks that the script works; RSS there
const sys = mac && dlopen('/usr/lib/libSystem.B.dylib', { proc_pid_rusage: { args: ['i32', 'i32', 'ptr'], returns: 'i32' } }).symbols
const zones = mac && mode === 'why' && dlopen('/usr/lib/libSystem.B.dylib', { malloc_zone_pressure_relief: { args: ['ptr', 'usize'], returns: 'usize' } }).symbols
const buf = new BigUint64Array(64), GB = 2 ** 30
const now = () => { if (!mac) { const c = process.cpuUsage(); return { foot: process.memoryUsage().rss, wrote: 0, cpu: (c.user + c.system) / 1e6 } } if (sys.proc_pid_rusage(process.pid, 4, buf)) throw new Error('rusage'); const c = process.cpuUsage(); return { foot: Number(buf[9]), wrote: Number(buf[19]), cpu: (c.user + c.system) / 1e6 } }
const st = JsStore.open({ path }); if (['steady', 'copy', 'hour', 'why'].includes(mode)) st.registerState({ id: 'small', strategy: 'snapshot' })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
await sleep(5000); const a = now(), series = []; const logs = []; let n = 0, ms = 0, peak = a.foot, saved = statSync(path + '/state-indexes.bin').ino, saves = 0
const line = (done) => { const at = logs.findIndex((x, i) => i && x - logs[i - 1] > 50); return JSON.stringify({ done, before: +(a.foot / GB).toFixed(2), copy: at, copyMB: at < 0 ? 0 : Math.round(logs[at] - logs[at - 1]), wrote: Math.round((now().wrote - a.wrote) / 1e6), series: series.map(Number) }) + '\n' }
const timer = setInterval(() => {
  if (mode === 'one-append') st.appendToStateJson(ID, { id: 'x' + n, timestamp: 1.8e12 + n, f0: 'c' + n })
  if (['steady', 'copy', 'hour', 'why'].includes(mode)) {
    for (let k = 0; k < 3; k++) st.setStateJson('small', { n, k, text: 'x'.repeat(200) })
    if (n % 3 === 0) st.appendToStateJson(ID, { id: 'x' + n, timestamp: 1.8e12 + n, f0: 'c' + n, text: 'y'.repeat(2000) })
    else st.setStateJson('small', { n, k: 3 })
    const m = statSync(path + '/state-indexes.bin'); if (m.ino !== saved) { saved = m.ino; saves++ }
  }
  if (mode !== 'no-sync' && process.env.SYNC !== 'no') { const t = performance.now(); st.sync(); ms += performance.now() - t }
  n++; const x = now(); peak = Math.max(peak, x.foot); series.push((x.foot / GB).toFixed(2)); logs.push(size('records.log'))
  if (mode === 'why') {
    if (process.env.RELIEF && (n === 120 || n === 165)) { Bun.gc(true); const g = now().foot; const freed = zones ? Number(zones.malloc_zone_pressure_relief(null, 0)) : 0; console.log(`GIVE BACK tick ${n} | before ${(x.foot / GB).toFixed(2)}, after the collector ${(g / GB).toFixed(2)}, after the malloc zones ${(now().foot / GB).toFixed(2)} GB, they say ${(freed / GB).toFixed(2)} GB`) }
    if ([100, 122, 146, 148, 152, 163, 167, 180].includes(n)) { console.log(`LOOK ${process.env.BUILD} tick ${n} | ${(x.foot / GB).toFixed(2)} GB, log ${logs.at(-1).toFixed(0)} MB`); if (mac) console.log(Bun.spawnSync(['sudo', 'footprint', String(process.pid)]).stdout.toString().split('\n').filter((l) => /MB|GB/.test(l)).slice(0, 9).join('\n')) }
  }
  if (mode === 'hour' && n % 60 === 0) appendFileSync(process.env.OUT, line(false))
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
if (mode === 'copy') {
  const g = series.map(Number), at = logs.findIndex((x, i) => i && x - logs[i - 1] > 50), rise = (i) => Math.max(...g.slice(i, i + 80)) - g[i]
  const best = (from) => { let r = 0, w = -1; for (let i = from; i < g.length; i++) if (rise(i) > r) { r = rise(i); w = i } return `${r.toFixed(2)} GB from tick ${w}` }
  console.log(`COPY ${process.env.BUILD} | ${at < 0 ? 'no full copy' : `full copy at tick ${at}, log +${(logs[at] - logs[at - 1]).toFixed(1)} MB, memory ${g[at - 1]} before, highest in the next 80 s ${Math.max(...g.slice(at, at + 80))}`} | largest rise within 80 s, first minute left out: ${best(60)}`)
  console.log('  every 5th second, GB:', series.filter((_, i) => i % 5 === 0).join(' '))
  if ((process.env.WANT === 'yes') !== (at >= 0)) { console.log('FAILED the copy did not come where the test expects it'); process.exitCode = 1 }
}
if (mode === 'hour') appendFileSync(process.env.OUT, line(true))
if (mode === 'unchanged') console.log(Bun.spawnSync(['sudo', 'footprint', String(process.pid)]).stdout.toString().split('\n').slice(4, 14).join('\n'))
st.close()
