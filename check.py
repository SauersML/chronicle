"""check.py FOLDER: can a program that knows only the file format of chronicle 0.6.0 read what the build with fewer saves writes?

FOLDER holds four stores with the same made-up life: old-close, old-kill (released 0.6.0), new-close, new-kill (the build), untouched since
their writer ended. This file is a reader of its own: it uses nothing of chronicle, only the layout read from v0.6.0's source.

Set before any numbers. PASSED means all of this:
 1 log       in both pairs the two logs have the same records, equal in every field but the time, and every checksum is right
 2 the rest  the same MANIFEST, the same blobs byte for byte, branches.bin equal but for the times
 3 closed    after close() state.bin says the same in both
 4 killed    the build's state.bin is older than its log, and state.bin plus the later changes in the log gives exactly 0.6.0's heads
 5 control   a reader that trusts the build's state.bin after a kill and doesn't look at the log misses changes (or this test shows nothing)
 6 saves     0.6.0 wrote a state file again in more than 500 of 600 rounds, the build in fewer than 30"""
import glob, os, struct, sys, zlib
import msgpack

D = sys.argv[1]
bad = []


def ok(n, what, good, say=""):
    print(f"{'ok  ' if good else 'BAD '} {n} {what}{': ' + say if say else ''}")
    if not good:
        bad.append(n)


def log(store):
    b, at, out = open(f"{D}/{store}/records.log", "rb").read(), 0, []
    while at < len(b):
        start = at
        assert b[at:at + 5] == b"REC\0\x01", f"{store}: no record at {at}"
        rid, seq, branch, ts = struct.unpack_from("<QQQq", b, at + 6)
        at += 38
        n, = struct.unpack_from("<H", b, at)
        typ, enc = b[at + 2:at + 2 + n].decode(), b[at + 2 + n]
        at += 3 + n
        n, = struct.unpack_from("<I", b, at)
        load = b[at + 4:at + 4 + n]
        at += 4 + n
        links = []
        for _ in range(2):
            n, = struct.unpack_from("<H", b, at)
            links.append(struct.unpack_from(f"<{n}Q", b, at + 2))
            at += 2 + 8 * n
        crc, = struct.unpack_from("<I", b, at)
        at += 4
        assert crc == zlib.crc32(load), f"{store}: wrong checksum at {start}"
        out.append({"at": start, "flags": b[start + 5], "id": rid, "seq": seq, "branch": branch, "ts": ts, "type": typ, "enc": enc, "load": load, "links": links})
    return out


def body(store, name, magic):
    b = open(f"{D}/{store}/{name}", "rb").read()
    assert b[:4] == magic, (store, name, b[:5])
    n, = struct.unpack_from("<Q", b, 5)
    assert len(b) == 13 + n, (store, name, len(b), n)
    return b[4], msgpack.unpackb(b[13:], strict_map_key=False, use_list=False)


def state(store):
    version, (heads, strategies) = body(store, "state.bin", b"STI\0")
    return version, {k: v for k, v in heads.items()}, strategies


def update(r):
    """(state, kind of change, offset of the change before)"""
    x = msgpack.unpackb(r["load"], strict_map_key=False, use_list=False)
    name, op, prev = (x["state_id"], x["operation"], x["prev_update_offset"]) if isinstance(x, dict) else x[:3]
    return name, op if isinstance(op, str) else next(iter(op)), prev


def blobs(store):
    root = f"{D}/{store}/blobs"
    return {os.path.relpath(p, root): open(p, "rb").read() for p in glob.glob(root + "/**", recursive=True) if os.path.isfile(p)}


def no_times(x):
    """branches.bin without its times: everything that lies in the last days and is a big number"""
    if isinstance(x, dict):
        return {no_times(k): no_times(v) for k, v in x.items()}
    if isinstance(x, tuple):
        return tuple(no_times(v) for v in x)
    return "a time" if isinstance(x, int) and x > 10**14 else x


logs = {s: log(s) for s in ("old-close", "old-kill", "new-close", "new-kill")}
kinds = {}
for r in logs["new-kill"]:
    k = "record " + r["type"] if r["type"] != "state_update" else update(r)[1]
    kinds[k] = kinds.get(k, 0) + 1
print("in the log of the build:", len(logs["new-kill"]), "records,", kinds)
for end in ("close", "kill"):
    a, b = logs["old-" + end], logs["new-" + end]
    diff = [k for x, y in zip(a, b) for k in x if k != "ts" and x[k] != y[k]]
    size = os.path.getsize(f"{D}/old-{end}/records.log"), os.path.getsize(f"{D}/new-{end}/records.log")
    ok(1, f"log after {end}", len(a) == len(b) and not diff and size[0] == size[1], f"{len(a)} and {len(b)} records, {size[0]} and {size[1]} bytes, fields that differ apart from the time: {len(diff)}")
    same = [open(f"{D}/{w}-{end}/MANIFEST", "rb").read() for w in ("old", "new")]
    ba, bb = blobs("old-" + end), blobs("new-" + end)
    ok(2, f"MANIFEST and blobs after {end}", same[0] == same[1] and ba == bb and len(ba) > 10, f"{len(ba)} and {len(bb)} blobs")
    raw = [body(f"{w}-{end}", "branches.bin", b"BRI\0") for w in ("old", "new")]
    ok(2, f"branches.bin after {end}", no_times(raw[0]) == no_times(raw[1]))
    names = [sorted(x for x in os.listdir(f"{D}/{w}-{end}")) for w in ("old", "new")]
    ok(2, f"names of the files after {end}", names[0] == names[1], ", ".join(names[1]))
a, b = state("old-close"), state("new-close")
ok(3, "state.bin after close", a == b, f"version {a[0]} and {b[0]}, {len(b[1])} heads")
sizes = [os.path.getsize(f"{D}/{w}-close/state-indexes.bin") for w in ("old", "new")]
ok(3, "state-indexes.bin after close", sizes[0] == sizes[1], f"{sizes[0]} and {sizes[1]} bytes")
a, b = state("old-kill"), state("new-kill")
upto = max(h[0] for h in b[1].values())
last = max(h[0] for h in a[1].values())
tail = [r for r in logs["new-kill"] if r["type"] == "state_update" and r["at"] > upto]
heads, broken = {k: h[0] for k, h in b[1].items()}, 0
for r in tail:
    name, _, prev = update(r)
    broken += heads.get((r["branch"], name)) != prev
    heads[r["branch"], name] = r["at"]
want = {k: h[0] for k, h in a[1].items()}
end = os.path.getsize(f"{D}/new-kill/records.log")
ok(4, "killed: state.bin plus the rest of the log", bool(tail) and not broken and heads == want, f"state.bin of the build ends {end - upto} bytes and {len(tail)} changes before the log's end (0.6.0: {end - last} bytes), {len(heads)} heads, links that don't fit: {broken}")
wrong = sum(1 for k, h in b[1].items() if want[k] != h[0]) + sum(k not in b[1] for k in want)
ok(5, "control: without the rest of the log", wrong > 0, f"{wrong} of {len(want)} heads too old")
n = [int(open(f"{D}/{w}-kill.saves").read()) for w in ("old", "new")]
ok(6, "rounds that wrote a state file again", n[0] > 500 and n[1] < 30, f"0.6.0 {n[0]}, the build {n[1]} of 600")
print("RESULT:", "PASSED" if not bad else f"NOT PASSED, points {sorted(set(bad))}")
sys.exit(bool(bad))
