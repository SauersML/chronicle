"""Rehearses swap.py on a made-up package folder and a made-up host that keeps a store and is started again whenever it ends, as launchd does.
    rehearse.py NEW_FILE     (needs bun, and the released 0.6.0 in ./node_modules)
macOS only. Every case prints ok or FAILED; the last line says how many failed."""
import hashlib, json, os, shutil, signal, subprocess, sys, tempfile, threading, time
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import swap  # noqa: E402
NEWFILE, BUN = os.path.abspath(sys.argv[1]), shutil.which("bun")
T = tempfile.mkdtemp(prefix="rehearse-")
PKG, STORE = f"{T}/host/node_modules/@animalabs/chronicle", f"{T}/store"
LIVE, fails, cases = f"{PKG}/{swap.NAME}", 0, 0
shutil.copytree(f"{os.getcwd()}/node_modules/@animalabs/chronicle", PKG)

HOST = r"""
import { createRequire } from 'node:module'
import { appendFileSync, existsSync, statSync } from 'node:fs'
const [, , pkg, path, acks] = process.argv, { JsStore } = createRequire(import.meta.url)(pkg), F = 8, N = 20000
const item = (i) => { const o = { i }; for (let f = 0; f < F; f++) o['f' + f] = `v-${f}-${i}-abcdefghijklmnop`; return o }
let st
if (existsSync(path + '/MANIFEST')) st = JsStore.open({ path })
else { st = JsStore.create({ path }); st.registerState({ id: 'm', strategy: 'append_log' }); st.appendManyToStateJson('m', Array.from({ length: N }, (_, i) => item(i))) }
for (let f = 0; f < F; f++) st.registerStateFieldIndex('m', '/f' + f, 'string')
st.sync(); let i = st.getStateLen('m')
const last = st.getStateItemJson('m', i - 1).i
appendFileSync(acks, JSON.stringify({ up: process.pid, n: i, last }) + '\n')
setInterval(() => { st.appendToStateJson('m', item(i)); st.sync(); i++; appendFileSync(acks, JSON.stringify({ n: i, ino: statSync(path + '/state-indexes.bin').ino }) + '\n') }, 20)
process.on('SIGTERM', () => { st.close(); process.exit(0) })
"""
open(f"{T}/host.mjs", "w").write(HOST)


def ok(name, good, more=""):
    global fails, cases
    cases += 1
    fails += not good
    print("ok    " if good else "FAILED", name, more, flush=True)


class Host:
    """Starts the made-up host again whenever it ends, until stopped."""
    def __init__(self, store):
        self.store, self.acks, self.on, self.p = store, store + ".acks", True, None
        open(self.acks, "w").close()
        threading.Thread(target=self.keep, daemon=True).start()

    def keep(self):
        while self.on:
            self.p = subprocess.Popen([BUN, f"{T}/host.mjs", f"{PKG}/index.js", self.store, self.acks], stderr=subprocess.PIPE, text=True)
            err = self.p.communicate()[1]
            if err.strip():
                print("  host said:", err.strip()[-300:])
            time.sleep(0.2)

    def lines(self):
        return [json.loads(x) for x in open(self.acks).read().split("\n")[:-1]]

    def ups(self):
        return [x for x in self.lines() if "up" in x]

    def end(self, sig, wait=60):
        """Ends the host with `sig` and waits for the next start. Gives (acknowledged before, found after)."""
        n, pid = len(self.ups()), self.ups()[-1]["up"]
        os.kill(pid, sig)
        t = time.time()
        while len(self.ups()) == n and time.time() - t < wait:
            time.sleep(0.05)
        L = self.lines()
        k = max(i for i, x in enumerate(L) if "up" in x)
        return max([x["n"] for x in L[:k]]), L[k]

    def steps(self, k=40):
        """Waits for k more acknowledged entries. True if the state file stayed the same file meanwhile (so saves are put off)."""
        a = len(self.lines())
        while len(self.lines()) < a + k:
            time.sleep(0.05)
        inos = [x["ino"] for x in self.lines()[a:] if "ino" in x]
        return len(set(inos)) == 1


def run(what, new=NEWFILE, **env):
    r = subprocess.run([sys.executable, "-I", f"{HERE}/swap.py", what, PKG, new], capture_output=True, text=True, env={**os.environ, **env})
    print("   ", (r.stdout + r.stderr).strip().replace("\n", "\n    "))
    return r.returncode


def which(pid):
    return next((w for p, _, w in swap.loaded(PKG) if p == pid), None)


print("== 1 the straight way: in, restart, kill, out, restart")
h, other = Host(STORE), Host(STORE + "-other")
while not h.ups() or not other.ups():
    time.sleep(0.1)
h.steps(), other.steps()
size = sum(os.path.getsize(f"{STORE}/{n}") for n in ("state.bin", "state-indexes.bin"))
ok("the made-up store is big enough for the new build to put saves off", size > 1 << 20, f"{size / 1e6:.1f} MB of state files")
ok("the released file saves at every sync", not h.steps())
ok("in", run("in") == 0 and swap.sha(LIVE) == swap.NEW)
ok("both hosts go on with what they had loaded", which(h.ups()[-1]["up"]) == which(other.ups()[-1]["up"]) == "a file from before" and not h.steps())
want, got = h.end(signal.SIGTERM)
ok("an ordinary restart takes the new file, nothing missing", got["n"] >= want and got["last"] == got["n"] - 1 and which(got["up"]) == "the file that lies there now", f"{want} acknowledged, {got['n']} found")
h.steps()
ok("now saves are put off", h.steps())
ok("the other host was not touched", len(other.ups()) == 1 and which(other.ups()[-1]["up"]) == "a file from before" and not other.steps())
want, got = h.end(signal.SIGKILL)
ok("killed on the new file, started again on it, nothing missing", got["n"] >= want and got["last"] == got["n"] - 1, f"{want} acknowledged, {got['n']} found")
h.steps(), h.steps()
ok("in again says it's already in", run("in") == 0 and swap.sha(LIVE) == swap.NEW)
ok("out while the new file is in use", run("out") == 0 and swap.sha(LIVE) == swap.OLD and h.steps())
want, got = h.end(signal.SIGKILL)
ok("killed on the new file, started again on the released one, nothing missing", got["n"] >= want and got["last"] == got["n"] - 1 and which(got["up"]) == "the file that lies there now", f"{want} acknowledged, {got['n']} found")
ok("the released file saves at every sync again", not h.steps())
ok("out again says there is nothing to do", run("out") == 0 and swap.sha(LIVE) == swap.OLD)

print("== 2 the way back after a crash, with nothing running")
run("in")
want, got = h.end(signal.SIGTERM)
h.steps(), h.steps()
h.on = False
os.kill(h.ups()[-1]["up"], signal.SIGKILL)
h.p.wait()
time.sleep(0.5)
want = max(x["n"] for x in h.lines())
ok("out with the host dead", run("out") == 0 and swap.sha(LIVE) == swap.OLD)
h2 = Host.__new__(Host)
h2.store, h2.acks, h2.on, h2.p = STORE, STORE + ".acks2", True, None
open(h2.acks, "w").close()
threading.Thread(target=h2.keep, daemon=True).start()
while not h2.ups():
    time.sleep(0.1)
got = h2.ups()[-1]
ok("the released file opens the store the killed host left, nothing missing", got["n"] >= want and got["last"] == got["n"] - 1, f"{want} acknowledged, {got['n']} found")

print("== 3 broken off: killed after every single file operation")
STOPPER = """
import os, signal, sys
sys.argv = ["swap.py", {what!r}, {pkg!r}, {new!r}]; sys.path.insert(0, {here!r})
import shutil, swap
left = [{k}]
swap.try_both = lambda *a: 0
def cut(f):
    def g(*a, **b):
        r = f(*a, **b)
        left[0] -= 1
        if left[0] == 0: os.kill(os.getpid(), signal.SIGKILL)
        return r
    return g
os.replace, os.chmod, os.fsync, shutil.copyfileobj = cut(os.replace), cut(os.chmod), cut(os.fsync), cut(shutil.copyfileobj)
swap.main({what!r}, {pkg!r}, {new!r})
"""
for what, start in (("in", "out"), ("out", "in")):
    whole, ends, k = True, True, 0
    while True:
        k += 1
        if what == "in" and os.path.exists(LIVE + swap.KEPT):
            os.replace(LIVE + swap.KEPT, f"{T}/kept-aside")          # so that making the kept copy is broken off too
        r = subprocess.run([sys.executable, "-c", STOPPER.format(what=what, pkg=PKG, new=NEWFILE, here=HERE, k=k)], capture_output=True, text=True)
        whole &= swap.sha(LIVE) in (swap.OLD, swap.NEW)
        if r.returncode == 0:
            break
        quiet = subprocess.run([sys.executable, "-I", f"{HERE}/swap.py", "out", PKG, NEWFILE], capture_output=True, text=True)
        ends &= quiet.returncode == 0 and swap.sha(LIVE) == swap.OLD
        if start == "in":
            swap.put(NEWFILE, swap.NEW, LIVE)
    ok(f"`{what}` killed at {k - 1} places: the file is always whole, and `out` always brings the released one back", whole and ends and k > 4)
run("out")

print("== 4 what it must refuse, with nothing changed")
bad = f"{T}/bad.node"
shutil.copyfile(NEWFILE, bad)
with open(bad, "r+b") as f:
    f.seek(5000)
    f.write(b"x")
ok("a new file that isn't the tested one", run("in", bad) != 0 and swap.sha(LIVE) == swap.OLD)
shutil.copyfile(LIVE, f"{T}/good-old")
shutil.copyfile(bad, LIVE)
ok("another version in the folder: in", run("in") != 0 and swap.sha(LIVE) == swap.sha(bad))
was, pj = open(f"{PKG}/package.json").read(), f"{PKG}/package.json"
with open(pj, "w") as f:
    f.write(was.replace('"version": "0.6.0"', '"version": "0.8.1"'))
ok("another version of the package: out refuses", '"0.8.1"' in open(pj).read() and run("out") != 0 and swap.sha(LIVE) == swap.sha(bad))
with open(pj, "w") as f:
    f.write(was)
os.replace(f"{T}/good-old", LIVE)
ok("no bun, so it can't be tried", run("in", PATH="/usr/bin:/bin") != 0 and swap.sha(LIVE) == swap.OLD)
run("in")
os.replace(LIVE + swap.KEPT, f"{T}/kept-aside")
ok("no kept copy: out refuses", run("out") != 0 and swap.sha(LIVE) == swap.NEW)
os.replace(f"{T}/kept-aside", LIVE + swap.KEPT)
os.replace(LIVE, f"{T}/gone")
ok("the file is gone altogether: out brings it back", run("out") == 0 and swap.sha(LIVE) == swap.OLD)


print("== 5 the way back when something else is wrong too")
run("in")
shutil.copyfile(bad, LIVE)
aside = f"{LIVE}.unknown-{swap.sha(bad)[:12]}"
ok("a damaged file in place: out brings the released one back and keeps the other", run("out") == 0 and swap.sha(LIVE) == swap.OLD and swap.sha(aside) == swap.sha(bad))
run("in")
os.replace(LIVE + swap.KEPT, f"{T}/kept-aside")
shutil.copyfile(f"{T}/kept-aside", LIVE + swap.KEPT2)
ok("only the copy from the first trial is there: out", run("out") == 0 and swap.sha(LIVE) == swap.OLD)
os.replace(f"{T}/kept-aside", LIVE + swap.KEPT)
img, vol = f"{T}/small.dmg", f"{T}/small"
subprocess.run(["hdiutil", "create", "-quiet", "-size", "90m", "-fs", "APFS", "-volname", "small", img], check=True)
os.makedirs(vol)
subprocess.run(["hdiutil", "attach", "-quiet", "-nobrowse", "-mountpoint", vol, img], check=True)
small = f"{vol}/chronicle"
os.makedirs(small)
for n in ("index.js", "package.json"):
    shutil.copyfile(f"{PKG}/{n}", f"{small}/{n}")
shutil.copyfile(NEWFILE, f"{small}/{swap.NAME}")
shutil.copyfile(LIVE, f"{small}/{swap.NAME}{swap.KEPT}")


def fill_up():
    with open(f"{vol}/filler", "ab", buffering=0) as f:
        for size in (1 << 20, 1 << 14, 4096):
            try:
                while True:
                    f.write(os.urandom(size))
            except OSError:
                pass


fill_up()
free = shutil.disk_usage(vol).free
r = subprocess.run([sys.executable, "-I", f"{HERE}/swap.py", "out", small, NEWFILE], capture_output=True, text=True)
print("   ", (r.stdout + r.stderr).strip().replace("\n", "\n    "))
ok("a full disk: out brings the released file back all the same", r.returncode == 0 and swap.sha(f"{small}/{swap.NAME}") == swap.OLD, f"{free / 1e6:.1f} MB free before")
subprocess.run(["hdiutil", "detach", "-quiet", vol])

print("== 6 the check on the made-up store catches a build that doesn't do what it should")
say = []
swap.NEW, keep = swap.OLD, swap.NEW
try:
    swap.try_both(PKG, LIVE, LIVE, BUN)
    ok("the released file in the new one's place", False)
except swap.Stop as e:
    ok("the released file in the new one's place", "every sync" in str(e), str(e))
swap.NEW = keep
h2.on = other.on = False
for x in (h2, other):
    os.kill(x.ups()[-1]["up"], signal.SIGTERM)
print(f"{cases} cases, {fails} FAILED" if fails else f"{cases} cases, ALL PASS")
sys.exit(1 if fails else 0)
