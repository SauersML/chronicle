"""side.py DIR WHAT...: the memory runs of saves.yml on one machine, side by side. WHAT: copy2, copy3 (one after the other), hour (beside them).

DIR holds new/ and old/, each with its own node_modules/@animalabs/chronicle and with saves.mjs. Everything is written below DIR.
Nothing outside DIR is touched. A program over LIMIT GB of memory is stopped, the others go on. All of them stop when DIR/STOP exists, when the power cable is
out, when less than MIN_FREE GB of disk are left, when the system is short of memory, or at END (HH:MM).
The output has the form that memory_rule.py reads. QUICK=1 is the short check on Linux: the same steps, no result to judge.
"""
import ctypes
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time

DIR, WHAT = os.path.realpath(sys.argv[1]) + "/", sys.argv[2:]
QUICK, MAC = os.environ.get("QUICK") == "1", sys.platform == "darwin"
LIMIT, MIN_FREE, END = float(os.environ.get("LIMIT", 2)), float(os.environ.get("MIN_FREE", 85)), os.environ.get("END", "23:59")
BUN = os.environ.get("BUN", "bun")
ENV = {k: v for k, v in os.environ.items() if k in ("PATH", "HOME", "TMPDIR", "LANG")} | {"BUN_JSC_forceRAMSize": "68719476736"}
OUT = DIR + time.strftime("out-%H%M%S/")
os.makedirs(OUT)
live, top, why, over, lock = {}, {}, [], [], threading.RLock()


def say(*a):
    with lock:
        print(time.strftime("%H:%M:%S"), *a, flush=True)
        with open(OUT + "log.txt", "a") as f:
            print(time.strftime("%H:%M:%S"), *a, file=f)


def footprint(pid):
    if not MAC:
        m = re.search(r"VmRSS:\s*(\d+)", open(f"/proc/{pid}/status").read())
        return int(m[1]) / 2 ** 20 if m else 0.0
    buf = (ctypes.c_uint64 * 64)()
    return buf[9] / 2 ** 30 if ctypes.CDLL("/usr/lib/libSystem.B.dylib").proc_pid_rusage(pid, 4, buf) == 0 else 0.0


def stop_all(reason):
    if not why:
        why.append(reason)
        say("STOPPED:", reason)
    for p in list(live.values()):
        p.terminate()


def text(*a):
    return subprocess.run(a, capture_output=True, text=True).stdout


def watch():
    n = 0
    while True:
        for name, p in list(live.items()):
            try:
                g = footprint(p.pid)
            except OSError:
                continue
            top[name] = max(top.get(name, 0), g)
            if g > LIMIT and name not in over:
                over.append(name)
                say(f"STOPPED {name}: {g:.2f} GB, over the limit of {LIMIT} GB")
                p.terminate()
        if os.path.exists(DIR + "STOP"):
            stop_all("the file STOP is there")
        if time.strftime("%H:%M") >= END:
            stop_all(f"it is {END}")
        if n % 10 == 0:
            free = shutil.disk_usage(DIR).free / 1e9
            if free < MIN_FREE:
                stop_all(f"only {free:.0f} GB of disk are free")
            if MAC and "AC Power" not in text("pmset", "-g", "batt"):
                stop_all("the power cable is out")
            if MAC and int((re.search(r"free percentage: (\d+)", text("memory_pressure", "-Q")) or [0, 100])[1]) < 30:
                stop_all("the system is short of memory")
        n += 1
        time.sleep(1)


def start(name, build, script, args, **env):
    if why:
        return None
    f = open(OUT + name.replace(" ", "-") + ".txt", "w")
    p = subprocess.Popen(["nice", "-n", "15", BUN, script, *args], cwd=DIR + build, env=ENV | env, stdout=f, stderr=subprocess.STDOUT)
    live[name] = p
    return p


def wait(name, p):
    if p is None:
        return False
    code = p.wait()
    live.pop(name, None)
    for x in open(OUT + name.replace(" ", "-") + ".txt"):
        if re.match(r"(RESULT|COPY|FAILED|error)", x):
            say(f"{name}: {x.strip()[:330]}")
    if code:
        say(f"FAILED {name}: exit {code}")
    say(f"{name}: highest seen from outside {top.get(name, 0):.2f} GB")
    return code == 0


def build_store(name, script, store, **env):
    ok = wait(name, start(name, "old", script, ["build", store], MallocLargeCache="0", BUN_JSC_forceRAMSize="1073741824", **env))
    if ok:
        say(name, "|", ", ".join(f"{f} {os.path.getsize(store + '/' + f) / 1e6:.0f} MB" for f in sorted(os.listdir(store)) if os.path.getsize(store + "/" + f) > 1e6))
    return ok


def clone(a, b):
    subprocess.run(["cp", "-c", "-R", a, b] if MAC else ["cp", "-R", a, b], check=True)


def copies(which):
    S = OUT + which + "/"
    os.makedirs(S)
    good = True
    for s, pre in (("due", "905" if QUICK else "860"), ("done", "920")):
        good = good and build_store(f"{which} build {s}", "saves.mjs", S + s, PRE=pre)
    lines = []
    for wave in ((("with99", "due", "cache0"), ("plain", "due", "cache0")),
                 (("with99", "done", "cache0"), ("plain", "done", "cache0"), ("with99", "done", "asis"))):
        run = []
        for b, s, c in wave if good else ():
            store, name = S + "-".join((b, s, c)), f"{which} {b} {s} {c}"
            clone(S + s, store)
            env = {"SECS": "40" if QUICK else "240", "WANT": "yes" if s == "due" else "no", "BUILD": f"{b} {s} {c}"}
            run.append((name, start(name, "new" if b == "with99" else "old", "saves.mjs", ["copy", store], **env, **({"MallocLargeCache": "0"} if c == "cache0" else {}))))
        for name, p in run:
            good = wait(name, p) and good
            lines += [x.rstrip()[:330] for x in open(OUT + name.replace(" ", "-") + ".txt") if x.startswith(("RESULT", "COPY", "FAILED"))]
    with open(OUT + which + ".rule.txt", "w") as f:
        f.write(f"== copy ({which[-1]}) {'success' if good else 'failure'} here\n" + "".join(f"   {x}\n" for x in lines))
    say(which, "is through:", "good" if good else "NOT COMPLETE", OUT + which + ".rule.txt")
    shutil.rmtree(S)


def hour():
    S = OUT + "hour/"
    os.makedirs(S)
    good = build_store("hour build", "saves.mjs", S + "s", TEXT="1150", PRE="880" if QUICK else "400")
    run = []
    for b, n in (("new", "new"), ("old", "0.6.0")) if good else ():
        clone(S + "s", S + b)
        name = f"hour {n}"
        run.append((name, start(name, b, "saves.mjs", ["hour", S + b], SECS="150" if QUICK else "3600", BUILD=n, OUT=f"{OUT}{b}.series.txt", MallocLargeCache="0")))
    for name, p in run:
        good = wait(name, p) and good
    judge()
    say("hour is through:", "complete" if good else "NOT COMPLETE")
    shutil.rmtree(S)


def judge():
    a, b = OUT + "new.series.txt", OUT + "old.series.txt"
    if os.path.exists(a) and os.path.exists(b):
        for x in text(BUN, DIR + "old/saves.mjs", "judge", a, b).splitlines():
            say(x)


signal.signal(signal.SIGTERM, lambda *a: stop_all("somebody ended the starter"))
signal.signal(signal.SIGINT, lambda *a: stop_all("somebody ended the starter"))
say("start:", *WHAT, "| limit", LIMIT, "GB each | free disk", round(shutil.disk_usage(DIR).free / 1e9), "GB |", text("sysctl", "-n", "vm.swapusage").strip() if MAC else "")
threading.Thread(target=watch, daemon=True).start()
tracks = []
if "hour" in WHAT:
    tracks.append(threading.Thread(target=hour))
if any(w.startswith("copy") for w in WHAT):
    tracks.append(threading.Thread(target=lambda: [copies(w) for w in WHAT if w.startswith("copy")]))
for t in tracks:
    t.start()
while any(t.is_alive() for t in tracks):
    time.sleep(1)
say("all through", "| stopped: " + why[0] if why else "", "|", text("sysctl", "-n", "vm.swapusage").strip() if MAC else "", "| highest:", json.dumps({k: round(v, 2) for k, v in top.items()}))
sys.exit(1 if why or over else 0)
