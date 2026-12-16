// read.mjs PACKAGE/index.js STORE [VALUES]     everything a program sees in the store through chronicle, as JSON (no times)
// VALUES: a folder that gets every list's value as it is, <branch>--<state>.json
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
const [, , pkg, path, values] = process.argv, { JsStore } = createRequire(import.meta.url)(pkg)
const st = JsStore.open({ path }), sha = (b) => b && createHash('sha256').update(b).digest('hex')
const out = { branches: st.listBranches().map((b) => [b.id, b.name, b.head, b.parentId ?? null, b.branchPoint ?? null]).sort(), values: {}, found: {} }
if (values) mkdirSync(values, { recursive: true })
for (const [, name] of out.branches) {
  st.switchBranch(name)
  for (const s of st.listStates().map((x) => x.id).sort()) {
    const v = s === 'files' ? Buffer.from(JSON.stringify(st.treeList(s, null))) : st.getState(s)
    if (values && v) writeFileSync(`${values}/${name}--${s}.json`, v)
    out.values[`${name}/${s}`] = [v?.length ?? null, sha(v), st.getStateLen(s) ?? null]
  }
  for (const v of ['v-3-3999-abcdefghijklmnop', 'v-3-5000-abcdefghijklmnop']) out.found[`${name}/${v}`] = st.queryStateIndexEq('messages', '/f3', v, {}) ?? null
}
st.switchBranch('main')
out.notes = st.query({ types: ['note'], limit: 5000 }).map((r) => [r.id, r.sequence, sha(r.payload)])
out.recovery = st.recovery() ? 'something was repaired' : 'nothing to repair'
console.log(JSON.stringify(out))
st.close()
