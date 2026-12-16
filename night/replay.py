"""What an open replays after a crash, and what that costs: before and after the update limit, and with #102."""
import os
import shutil
import subprocess
from pathlib import Path

ROOT = Path.cwd()
REPO = ROOT / "tools"
BUILDS = {
    "before": "c0f5e823a7b3bb4cfbbcea64d1e86cd1c2f1afc6",
    "after": "origin/tmp/night-99",
    "joined": "origin/tmp/night-joined",
}


def run(*args, cwd=None):
    out = subprocess.run([str(a) for a in args], cwd=cwd, capture_output=True, text=True)
    assert out.returncode == 0, (args, out.stdout[-2000:], out.stderr[-2000:])
    return out.stdout.strip()


for name, ref in BUILDS.items():
    tree = ROOT / name
    run("git", "worktree", "add", "--detach", tree, ref, cwd=REPO)
    (tree / "examples").mkdir(exist_ok=True)
    shutil.copy(REPO / "night/replay_cost.rs", tree / "examples/replay_cost.rs")
    run("cargo", "build", "--release", "--example", "replay_cost", cwd=tree)
    print(name, run("git", "rev-parse", "HEAD", cwd=tree), flush=True)


def tool(build, *args):
    return run(ROOT / build / "target/release/examples/replay_cost", *args)


base = ROOT / "base"
print(tool("after", "build", base), flush=True)
print(run("df", "-h", ROOT), run("free", "-m"), sep="\n", flush=True)
CASES = [
    ("before", [None, ("host", 10_000), ("host", 100_000), ("log", 100_000), ("redacts", 1_000)]),
    ("after", [None, ("host", 10_000), ("host", 100_000), ("log", 100_000), ("redacts", 1_000)]),
    ("joined", [None, ("host", 10_000), ("redacts", 1_000)]),
]
for build, tails in CASES:
    for tail in tails:
        store = ROOT / "store"
        if store.exists():
            shutil.rmtree(store)
        shutil.copytree(base, store)
        tool(build, "close", store)
        print(f"== {build}: {tail or 'closed, nothing to replay'}", flush=True)
        if tail:
            print("  ", tool(build, "tail", store, *tail))
        for _ in range(3):
            print("  ", tool(build, "open", store), flush=True)
        subprocess.run(["sudo", "sh", "-c", "sync; echo 3 > /proc/sys/vm/drop_caches"], check=True)
        print("   cold:", tool(build, "open", store), flush=True)
print("cpus", os.cpu_count())
