# The change, with another way to read the store's summaries where memory is checked against them.
import sys
folder, kind = sys.argv[1:]
path = folder + '/src/strategies/autobiographical.ts'
text = open(path).read()
def put(old, new, count=1):
    global text
    assert text.count(old) == count, (text.count(old), old)
    text = text.replace(old, new)
if kind == 'plain':  # a read each time, as on main
    put('const stored = this.readPersistedSummariesShared();', 'const stored = this.store?.getStateJson(this.summariesStateId);', 3)
elif kind == 'latest':  # the newest copy only, let go when the job ends
    put('value: WeakRef<object> | null; raw: unknown }', 'value: unknown }')
    a, b = text.index('      if (memo.value === null) return memo.raw;'), text.index('    const value = store.getStateJson(this.summariesStateId);\n    this._persistedSummariesMemo')
    text = text[:a] + '      return memo.value;\n    }\n' + text[b:]
    a = text.index('    this._persistedSummariesMemo = value !== null')
    b = text.index('    return value;', a)
    text = text[:a] + '    this._persistedSummariesMemo = { branch, head, value };\n    setImmediate(() => { this._persistedSummariesMemo = null; });\n' + text[b:]
else:
    raise SystemExit(kind)
open(path, 'w').write(text)
