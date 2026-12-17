"""Runs trim.py on a log and prints exit code, time, its own memory at the peak (RssAnon) and everything mapped (VmHWM): peak.py LOG"""
import re
import subprocess
import sys
import time

began = time.time()
p = subprocess.Popen([sys.executable, "-I", "trim.py", sys.argv[1]], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
own = whole = 0
while p.poll() is None:
    try:
        text = open(f"/proc/{p.pid}/status").read()
    except OSError:
        break
    own = max([own] + [int(x) for x in re.findall(r"RssAnon:\s+(\d+)", text)])
    whole = max([whole] + [int(x) for x in re.findall(r"VmHWM:\s+(\d+)", text)])
    time.sleep(0.005)
out, err = p.communicate()
print(f"exit {p.returncode}, {time.time() - began:.1f} s, own memory {own // 1024} MB, with file pages {whole // 1024} MB | {' | '.join(out.splitlines())[:300]} {err[-200:]}")
