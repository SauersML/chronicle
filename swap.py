"""Exchanges chronicle's native file in one package folder, and puts the released one back.
    swap.py look|in|out PACKAGE_FOLDER NEW_FILE
look  only says what lies there and which running processes have which file loaded.
in    the tested build (0.6.0 that saves large state files only as the log grows) takes the place of the released 0.6.0. Before anything is
      touched, both files are tried on a small made-up store: written by the new one, killed in the middle, opened by the new one and by the
      released one, nothing acknowledged missing.
out   the released 0.6.0 is back, whatever happened before. Needs nothing running, and works after a crash, a kill or a broken-off `in`.
Neither starts or stops anything: a process keeps the file it has loaded until its own next start. The file is replaced in one move, so
the old or the new one always lies there whole. The store's format is the same in both. Nothing here deletes a file it didn't make."""
import fcntl, hashlib, json, os, shutil, signal, subprocess, sys, tempfile, time
NAME = "chronicle.darwin-arm64.node"
OLD = "d6cd60607b2a8d1cacad26ce857d29ac141b59c76000f063a7d3b10713b62c0e"      # as released in 0.6.0
NEW = "d461d321bf41a165e0d734d582e9b9754b11ef5500126352e78851d8b32c70d6"      # host/0.6-sync, built by run 49674578954
KEPT, KEPT2 = ".bak-released-0.6.0", ".bak-1215-060"      # the second one is from the first trial, the same file
ROOM = 300 * 10**6
NAMES = {OLD: "the released 0.6.0", NEW: "the new build", None: "missing"}

TRY = r"""
import { createRequire } from 'node:module'
import { writeSync } from 'node:fs'
const [, , pkg, what, store] = process.argv, { JsStore } = createRequire(import.meta.url)(pkg)
const N = 10000, F = 6
const item = (i) => { const o = { i }; for (let f = 0; f < F; f++) o['f' + f] = `v-${f}-${i}-abcdefghijklmnop`; return o }
if (what === 'write') {
  const st = JsStore.create({ path: store }); st.registerState({ id: 'm', strategy: 'append_log' })
  st.appendManyToStateJson('m', Array.from({ length: N }, (_, i) => item(i)))
  for (let f = 0; f < F; f++) st.registerStateFieldIndex('m', '/f' + f, 'string')
  st.sync()
  for (let i = N; ; i++) { st.appendToStateJson('m', item(i)); st.sync(); writeSync(1, i + 1 + '\n') }   // until it is killed
} else {
  // every entry since the big first one has to be the one that was written, and the field index has to find the last one
  const st = JsStore.open({ path: store }), n = st.getStateLen('m')
  for (let f = 0; f < F; f++) st.registerStateFieldIndex('m', '/f' + f, 'string')      // as the hosts do at every start
  let wrong = 0; for (let i = N - 5; i < n; i++) { const g = st.getStateItemJson('m', i), w = item(i); if (!g || Object.keys(w).some((k) => g[k] !== w[k])) wrong++ }
  const at = st.queryStateIndexEq('m', '/f3', item(n - 1).f3, {})
  console.log(JSON.stringify({ n, wrong, found: at?.length === 1 && at[0] === n - 1 })); st.close()
}
"""


class Stop(Exception):
    pass


def sha(p):
    if not os.path.exists(p):
        return None
    with open(p, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def named(s):
    return NAMES.get(s, f"another file ({s[:12]})")


def put(src, want, live):
    """src takes live's place in one move, checked before and after."""
    tmp = live + ".tmp-swap"
    with open(src, "rb") as a, open(tmp, "wb") as b:
        shutil.copyfileobj(a, b)
        b.flush()
        os.fsync(b.fileno())
        try:
            fcntl.fcntl(b.fileno(), getattr(fcntl, "F_FULLFSYNC", 51))      # on macOS only this empties the drive's own cache
        except OSError:
            pass                                                            # a volume that can't do it
    os.chmod(tmp, 0o644)
    if sha(tmp) != want:
        raise Stop("the copy didn't arrive whole; nothing changed")
    os.replace(tmp, live)
    d = os.open(os.path.dirname(live), os.O_RDONLY)
    try:
        os.fsync(d)
    finally:
        os.close(d)
    if sha(live) != want:
        raise Stop("the file in place is not the one that was put there. Run `out`")


def package(at, folder, native):
    """A folder that loads `native` the way the real package does."""
    os.makedirs(at)
    for n in ("index.js", "package.json"):
        shutil.copyfile(f"{folder}/{n}", f"{at}/{n}")
    shutil.copyfile(native, f"{at}/{NAME}")
    return at


def try_both(folder, new, old, bun):
    """The new file on a made-up store, killed in the middle; then both files must find everything that was acknowledged, unchanged."""
    with tempfile.TemporaryDirectory(prefix="swap-try-") as t:
        with open(f"{t}/try.mjs", "w") as f:
            f.write(TRY)
        pk = {"new": package(f"{t}/new", folder, new), "old": package(f"{t}/old", folder, old)}
        p = subprocess.Popen([bun, f"{t}/try.mjs", pk["new"] + "/index.js", "write", f"{t}/s"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        acked, t0, first = 0, time.time(), None
        try:
            for line in p.stdout:
                acked = int(line)
                first = first or (acked, os.stat(f"{t}/s/state-indexes.bin").st_ino)
                if acked - first[0] >= 60 or time.time() - t0 > 40:
                    break
            again = first is not None and os.stat(f"{t}/s/state-indexes.bin").st_ino != first[1]
        finally:
            p.send_signal(signal.SIGKILL)
            rest, err = p.communicate()
        acked = max([acked] + [int(x) for x in rest.split("\n")[:-1] if x.isdigit()])
        if not first or acked - first[0] < 60:
            raise Stop(f"the new file doesn't work on this machine: {err.strip()[-300:] or 'too slow'}")
        if again:
            raise Stop("the new file still saves the large state files at every sync, so it isn't the build it should be")
        for who in ("new", "old"):
            shutil.copytree(f"{t}/s", f"{t}/s-{who}")
            r = subprocess.run([bun, f"{t}/try.mjs", pk[who] + "/index.js", "read", f"{t}/s-{who}"], capture_output=True, text=True, timeout=60)
            got = json.loads(r.stdout) if r.returncode == 0 else None
            if not got or got["n"] < acked or got["wrong"] or not got["found"]:
                raise Stop(f"after a kill {NAMES[NEW if who == 'new' else OLD]} doesn't find everything: {acked} acknowledged, found {got or r.stderr.strip()[-300:]}")
        return acked - first[0]


def loaded(folder):
    """[(pid, start, which file)] of the running processes that have a native file of this folder loaded."""
    live, out = os.path.realpath(f"{folder}/{NAME}"), []
    now = os.stat(live).st_ino if os.path.exists(live) else None
    ps = subprocess.run(["ps", "-axo", "pid=,lstart=,comm="], capture_output=True, text=True).stdout.splitlines()
    procs = {p[0]: " ".join(p[2:5]) for p in (x.split(None, 6) for x in ps) if len(p) == 7 and os.path.basename(p[6].strip()) in ("bun", "node")}
    if not procs:
        return out
    pid = ino = None
    for x in subprocess.run(["lsof", "-w", "-a", "-p", ",".join(procs), "-d", "txt", "-F", "pin"], capture_output=True, text=True).stdout.splitlines():
        if x[0] == "p":
            pid = x[1:]
        elif x[0] == "i":
            ino = x[1:]
        elif x[0] == "n" and x[1:].startswith(live):
            out.append((int(pid), procs[pid], "the file that lies there now" if ino == str(now) else "a file from before"))
    return out


def tell(folder, say):
    live = f"{folder}/{NAME}"
    say(f"in the folder now: {named(sha(live))}")
    for pid, since, which in loaded(folder):
        say(f"  process {pid}, running since {since}, has loaded {which}")


def go(folder, new, bun, say=print):
    live, kept = f"{folder}/{NAME}", f"{folder}/{NAME}{KEPT}"
    if sha(live) == NEW:
        say("already in, nothing done")
        return tell(folder, say)
    if sha(live) != OLD:
        raise Stop(f"nothing done: in the folder is {named(sha(live))}, not the released 0.6.0")
    if sha(new) != NEW:
        raise Stop("nothing done: the new file is not the tested build")
    with open(f"{folder}/package.json") as f:
        if json.load(f)["version"] != "0.6.0":
            raise Stop("nothing done: the package is not 0.6.0")
    free = min(shutil.disk_usage(folder).free, shutil.disk_usage(tempfile.gettempdir()).free)
    if free < ROOM:
        raise Stop(f"nothing done: only {free / 1e6:.0f} MB are free")
    say(f"tried on a made-up store: {try_both(folder, new, live, bun)} saves, a kill, opened by both files, nothing missing")
    if sha(kept) != OLD:
        put(live, OLD, kept)
    put(new, NEW, live)
    say("DONE. Each process takes the new file at its own next start, not before")
    tell(folder, say)


def back(folder, say=print):
    live = f"{folder}/{NAME}"
    now, good = sha(live), [p for p in (live + KEPT, live + KEPT2) if sha(p) == OLD]
    if now == OLD:
        say("the released 0.6.0 is already there, nothing done")
        return tell(folder, say)
    if not good:
        raise Stop("nothing done: there is no whole copy of the released file beside it")
    if now not in (NEW, None):
        with open(f"{folder}/package.json") as f:
            version = json.load(f)["version"]
        if version != "0.6.0":
            raise Stop(f"nothing done: the package is {version} now. Somebody has installed another version since; ask them first")
        aside = f"{live}.unknown-{now[:12]}"               # damaged, or a build of somebody else's: kept under another name, takes no room
        try:
            if not os.path.exists(aside):
                os.link(live, aside)
            say(f"there was {named(now)}; it is kept as {os.path.basename(aside)}")
        except OSError as e:
            say(f"there was {named(now)}; it could not be kept ({e})")
    try:
        put(good[0], OLD, live)
    except OSError as e:                                   # no room for a copy: the kept file itself takes its place, which needs none
        say(f"no copy possible ({e}), so the kept file itself goes in")
        os.replace(good[-1], live)
        if sha(live) != OLD:
            raise Stop("the file in place is not the released one")
    say("DONE. The released 0.6.0 is back. A process that has the new file loaded keeps it until its own next start")
    tell(folder, say)


def main(what, folder, new, bun="bun"):
    try:
        if what == "look":
            tell(folder, print)
        elif what == "in":
            go(folder, new, bun)
        elif what == "out":
            back(folder)
        else:
            raise Stop(__doc__)
    except (Stop, OSError, subprocess.SubprocessError) as e:
        sys.exit(f"{e}" if isinstance(e, Stop) else f"STOPPED ({type(e).__name__}: {e}). In the folder is {named(sha(folder + '/' + NAME))}")


if __name__ == "__main__":
    if len(sys.argv) != 4:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2].rstrip("/"), sys.argv[3])
