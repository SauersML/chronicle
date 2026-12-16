"""What an open replays after a crash, and what that costs: before and after the update limit, and with #102."""
import os
import shutil
import subprocess
from pathlib import Path

ROOT = Path.cwd()
REPO = ROOT / "tools"
BUILDS = {"after": "3da25dcf11ebc47b3de50dd8db0cb9d3f6d5379d"}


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
def opens(store, title):
    print("  " + title, flush=True)
    for _ in range(3):
        print("    ", tool("after", "open", store), flush=True)


for mix, count in [("host", 9_500), ("messages", 100), ("redacts", 1_000), ("redacts", 9_500)]:
    store = ROOT / "store"
    if store.exists():
        shutil.rmtree(store)
    shutil.copytree(base, store)
    tool("after", "close", store)
    print("==", tool("after", "tail", store, mix, count), flush=True)
    opens(store, "after the crash")
    tool("after", "close", store)
    opens(store, "the same store after a close")
print("cpus", os.cpu_count())
