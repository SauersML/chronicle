"""check.py OLD/index.js NEW/index.js OUT     can a program that knows only the file format of chronicle 0.6.0 read what the build with
fewer saves writes, and is anything missing after kills? Everything here is made up.

This file is a reader of its own: it uses nothing of chronicle, only the layout read from v0.6.0's source.
Four stores with the same life: old-close, old-kill (released 0.6.0), new-close, new-kill (the build), untouched since their writer ended.

Set before any numbers of this version. PASSED means all of this:
 1 log       in both pairs the two logs have the same entries, equal in every field but the two times, and every checksum is right
 2 the rest  the same MANIFEST, the same blobs byte for byte, branches.bin equal but for the times
 3 closed    after close() state.bin says the same in both, and state-indexes.bin has the same length
 4 killed    the build's state.bin is at least 1000 changes older than its log, and with the later changes it gives exactly 0.6.0's heads
 5 control   a reader that trusts the build's state.bin after a kill and doesn't look at the log misses changes
 6 saves     0.6.0 wrote a state file again in more than 3000 of 3600 rounds, the build in fewer than 60
 7 the same  through chronicle, 0.6.0 and the build see the same in all four stores
 8 kills     12 times: written, killed at some moment, started again on the same store. Each time both builds find every entry that was
             said to be saved, each with the right contents, and so do they at the end
 9 running   a copy taken while the build writes (state files first, log last) opens in both, with every entry saved before the copy began
10 damaged   one byte wrong in the log behind state.bin: both builds refuse to open it
(First version, run 49894163987: point 1 failed because each change carries its time a second time inside its contents, which that version
didn't know, and it stopped at branches.bin, whose head it read wrong. Points 7 to 10 are new.)"""
import glob, json, os, random, shutil, struct, subprocess, sys, time, zlib
import msgpack

OLD, NEW, OUT = (os.path.abspath(x) for x in sys.argv[1:4])
D, C, GIVE = OUT + "/stores", OUT + "/copies", OUT + "/made-up-stores"
PKG, bad = {"old": OLD, "new": NEW}, []
for d in (D, C, GIVE):
    os.makedirs(d)


def ok(n, what, good, say=""):
    print(f"{'ok  ' if good else 'BAD '} {n} {what}{': ' + say if say else ''}", flush=True)
    if not good:
        bad.append(n)


def node(script, *a, fine=(0,)):
    r = subprocess.run(["node", script, *a], capture_output=True, text=True)
    if r.returncode not in fine:
        raise SystemExit(f"{script} {a}: {r.returncode}\n{r.stderr[-1500:]}")
    return r


def entries(path):
    b, at, out = open(path + "/records.log", "rb").read(), 0, []
    while at < len(b):
        start = at
        assert b[at:at + 5] == b"REC\0\x01", f"{path}: no entry at {at}"
        rid, seq, branch, ts = struct.unpack_from("<QQQq", b, at + 6)
        at += 38
        n, = struct.unpack_from("<H", b, at)
        typ, enc = b[at + 2:at + 2 + n].decode(), b[at + 2 + n]
        at += 3 + n
        n, = struct.unpack_from("<I", b, at)
        inside, load = at + 4, b[at + 4:at + 4 + n]
        at += 4 + n
        links = []
        for _ in range(2):
            n, = struct.unpack_from("<H", b, at)
            links.append(struct.unpack_from(f"<{n}Q", b, at + 2))
            at += 2 + 8 * n
        crc, = struct.unpack_from("<I", b, at)
        at += 4
        assert crc == zlib.crc32(load), f"{path}: wrong checksum at {start}"
        if typ == "state_update":
            load = msgpack.unpackb(load, strict_map_key=False, use_list=False)
            load.pop("timestamp")                              # the same time as in the head of the entry
        out.append({"at": start, "flags": b[start + 5], "id": rid, "seq": seq, "branch": branch, "type": typ, "enc": enc, "load": load, "links": links, "inside": inside, "size": n})
    return out


def body(path, name, magic, skip):
    b = open(f"{path}/{name}", "rb").read()
    n, = struct.unpack_from("<Q", b, 5 + skip)
    assert b[:4] == magic and len(b) == 13 + skip + n, (path, name, len(b), n)
    return b[4], b[5:5 + skip], msgpack.unpackb(b[13 + skip:], strict_map_key=False, use_list=False)


def state(path):
    v, _, (heads, strategies) = body(path, "state.bin", b"STI\0", 0)
    return v, heads, strategies


def blobs(path):
    root = path + "/blobs"
    return {os.path.relpath(p, root): open(p, "rb").read() for p in glob.glob(root + "/**", recursive=True) if os.path.isfile(p)}


def no_times(x):
    if isinstance(x, dict):
        return {no_times(k): no_times(v) for k, v in x.items()}
    if isinstance(x, tuple):
        return tuple(no_times(v) for v in x)
    return "a time" if isinstance(x, int) and x > 10**14 else x


def seen(path, who, values=None):
    """what a build sees, on a fresh copy; or None and its words when it refuses"""
    to = f"{C}/{random.randrange(10**12)}"
    shutil.copytree(path, to)
    r = subprocess.run(["node", "read.mjs", PKG[who], to] + ([values] if values else []), capture_output=True, text=True)
    return (json.loads(r.stdout), "") if r.returncode == 0 else (None, next((x for x in r.stderr.splitlines() if "Error" in x), r.stderr[-200:]))


for w in ("old", "new"):
    for end in ("close", "kill"):
        print(node("make.mjs", PKG[w], f"{D}/{w}-{end}", end, fine=(0,) if end == "close" else (-9,)).stdout.strip())
logs = {s: entries(f"{D}/{s}") for s in ("old-close", "old-kill", "new-close", "new-kill")}
kinds = {}
for r in logs["new-kill"]:
    op = r["load"]["operation"] if r["type"] == "state_update" else "entry of its own"
    k = op if isinstance(op, str) else next(iter(op))
    kinds[k] = kinds.get(k, 0) + 1
print("in the build's log:", len(logs["new-kill"]), "entries,", kinds)
for end in ("close", "kill"):
    a, b = logs["old-" + end], logs["new-" + end]
    diff = [k for x, y in zip(a, b) for k in x if x[k] != y[k]]
    size = [os.path.getsize(f"{D}/{w}-{end}/records.log") for w in ("old", "new")]
    ok(1, f"log after {end}", len(a) == len(b) and not diff and size[0] == size[1], f"{len(a)} and {len(b)} entries, {size[0]} and {size[1]} bytes, fields that differ apart from the times: {len(diff)}")
    same = [open(f"{D}/{w}-{end}/MANIFEST", "rb").read() for w in ("old", "new")]
    ba, bb = blobs(f"{D}/old-{end}"), blobs(f"{D}/new-{end}")
    ok(2, f"MANIFEST and blobs after {end}", same[0] == same[1] and ba == bb and len(ba) > 10, f"{len(ba)} and {len(bb)} blobs")
    raw = [body(f"{D}/{w}-{end}", "branches.bin", b"BRI\0", 8) for w in ("old", "new")]
    ok(2, f"branches.bin after {end}", no_times(raw[0]) == no_times(raw[1]))
    names = [sorted(os.listdir(f"{D}/{w}-{end}")) for w in ("old", "new")]
    ok(2, f"names of the files after {end}", names[0] == names[1], ", ".join(names[1]))
a, b = state(D + "/old-close"), state(D + "/new-close")
ok(3, "state.bin after close", a == b, f"version {a[0]} and {b[0]}, {len(b[1])} heads")
sizes = [os.path.getsize(f"{D}/{w}-close/state-indexes.bin") for w in ("old", "new")]
ok(3, "state-indexes.bin after close", sizes[0] == sizes[1], f"{sizes[0]} and {sizes[1]} bytes")


def behind(path, log):
    """(offset of the newest change in state.bin, the later changes, the heads with them, links that don't fit)"""
    heads = {k: h[0] for k, h in state(path)[1].items()}
    upto, broken = max(heads.values()), 0
    tail = [r for r in log if r["type"] == "state_update" and r["at"] > upto]
    for r in tail:
        k = r["branch"], r["load"]["state_id"]
        broken += heads.get(k) != r["load"]["prev_update_offset"]
        heads[k] = r["at"]
    return upto, tail, heads, broken


want = {k: h[0] for k, h in state(D + "/old-kill")[1].items()}
upto, tail, heads, broken = behind(D + "/new-kill", logs["new-kill"])
end = os.path.getsize(D + "/new-kill/records.log")
ok(4, "killed: state.bin plus the rest of the log", len(tail) >= 1000 and not broken and heads == want, f"state.bin of the build ends {len(tail)} changes and {end - upto} bytes before the log's end, 0.6.0's {end - max(want.values())} bytes; {len(heads)} heads, links that don't fit: {broken}")
wrong = sum(h[0] != want.get(k) for k, h in state(D + "/new-kill")[1].items())
ok(5, "control: without the rest of the log", wrong > 0, f"{wrong} of {len(want)} heads too old")
n = [int(open(f"{D}/{w}-kill.saves").read()) for w in ("old", "new")]
ok(6, "rounds that wrote a state file again", n[0] > 3000 and n[1] < 60, f"0.6.0 {n[0]}, the build {n[1]} of 3600")
views = [seen(f"{D}/{s}", w) for s in logs for w in ("old", "new")]
ok(7, "both builds see the same in all four stores", all(v[0] and v[0] == views[0][0] for v in views), f"{len(views)} looks; {[v[1] for v in views if v[1]][:2]}")

random.seed(16)
s, acked, tries = f"{D}/again", 0, []
for i in range(12):
    p = subprocess.Popen(["node", "again.mjs", NEW, s, "write"], stdout=subprocess.PIPE, text=True)
    first = int(p.stdout.readline())
    gone = max(0, acked - first)                                # what was said to be saved and isn't there at the next start
    time.sleep(random.uniform(0.05, 1.5))
    p.kill()
    acked = max([first] + [int(x) for x in p.stdout.read().split("\n")[:-1] if x.isdigit()])
    got = {}
    for who in ("old", "new"):
        shutil.copytree(s, f"{C}/again-{i}-{who}")
        got[who] = json.loads(node("again.mjs", PKG[who], f"{C}/again-{i}-{who}", "check").stdout)
    tries.append((gone == 0 and all(g["n"] in (acked, acked + 1) and not g["wrong"] and g["index"] is True for g in got.values()), acked, got))
ok(8, "12 kills and new starts on one store", all(t[0] for t in tries) and tries[-1][1] > 5000, f"entries said to be saved after each kill: {[t[1] for t in tries]}; {[t for t in tries if not t[0]][:2]}")

p = subprocess.Popen(["node", "make.mjs", NEW, f"{D}/running", "slow"], stdout=subprocess.PIPE, text=True)
for line in p.stdout:
    i, before = map(int, line.split())
    if i >= 2500:
        break
to = f"{GIVE}/2-copied-while-running/store"
os.makedirs(to)
for f in ("branches.bin", "state.bin", "state-indexes.bin", "MANIFEST"):
    shutil.copyfile(f"{D}/running/{f}", f"{to}/{f}")
time.sleep(1)
with open(f"{D}/running/records.log", "rb") as a, open(f"{to}/records.log", "wb") as b:
    shutil.copyfileobj(a, b)
shutil.copytree(f"{D}/running/blobs", f"{to}/blobs", dirs_exist_ok=True)
alive = p.poll() is None
p.kill()
views = [seen(to, w, f"{os.path.dirname(to)}/expected" if w == "old" else None) for w in ("old", "new")]
last = max((x.get("i", 0) for x in json.load(open(f"{os.path.dirname(to)}/expected/main--messages.json")) if isinstance(x, dict)), default=0) if views[0][0] else -1
ok(9, "copied while running", alive and bool(views[0][0]) and views[0][0] == views[1][0] and last >= before - 1, f"newest entry before the copy began {before - 1}, newest in the copy {last}; {[v[1] for v in views if v[1]]}")

to = f"{GIVE}/1-state-far-behind"
shutil.copytree(D + "/new-kill", to + "/store")
far = seen(to + "/store", "old", to + "/expected")[0]
to3 = f"{GIVE}/3-damaged-behind-state"
shutil.copytree(D + "/new-kill", to3 + "/store")
shutil.copytree(to + "/expected", to3 + "/expected-without-the-damage")
hit = [r for r in tail if r["load"]["state_id"] == "messages" and "Append" in r["load"]["operation"]]
hit = hit[len(hit) // 2]
raw = bytearray(open(to3 + "/store/records.log", "rb").read())
place = raw.index(b"abcdefghijklmnop", hit["inside"])
raw[place] ^= 1
open(to3 + "/store/records.log", "wb").write(raw)
views = [seen(to3 + "/store", w) for w in ("old", "new")]
ok(10, "one byte wrong behind state.bin", not views[0][0] and not views[1][0], f"0.6.0 says: {views[0][1][:160]}")
for d, x in ((to, far), (os.path.dirname(f"{GIVE}/2-copied-while-running/store"), seen(f"{GIVE}/2-copied-while-running/store", "old")[0])):
    json.dump(x, open(d + "/expected.json", "w"))
later = [r for r in tail if r["at"] > hit["at"]]
facts = {"state.bin ends at offset": upto, "changes behind it": len(tail), "damaged entry": {"offset": hit["at"], "id": hit["id"], "sequence": hit["seq"], "list": "messages", "kind": "Append", "the wrong byte is at": place},
         "changes after the damaged one": len(later), "length of the log": end}
json.dump(facts, open(to3 + "/damage.json", "w"), indent=1)
print("made for the import:", json.dumps(facts))
print("RESULT:", "PASSED" if not bad else f"NOT PASSED, points {sorted(set(bad))}")
sys.exit(bool(bad))
