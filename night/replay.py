"""What an open replays after a crash, and what that costs: before and after the update limit, and with #102."""
import os
import shutil
import subprocess
from pathlib import Path

ROOT = Path.cwd()
REPO = ROOT / "tools"
BUILDS = {"after": "3da25dcf11ebc47b3de50dd8db0cb9d3f6d5379d", "delta": "cc6ef51081928c7a60cb3c56881ff315a93a6336", "joined": "07c03dd7d275a990d0ab8195f9d69b7d5648563b"}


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
def fresh(build):
    store = ROOT / "store"
    if store.exists():
        shutil.rmtree(store)
    shutil.copytree(base, store)
    tool(build, "close", store)
    return store


for build in BUILDS:
    print("=====", build, flush=True)
    store = fresh(build)
    print("==", tool(build, "steady", store, "messages", 130, 5), flush=True)
    for _ in range(3):
        print("    ", tool(build, "open", store), flush=True)
    for _ in range(3):
        print("     read first:", tool(build, "open", store, "read"), flush=True)
    for mix, count in [("host", 4_000), ("messages", 1_000)]:
        print("==", tool(build, "steady", fresh(build), mix, count, 5), flush=True)
print("cpus", os.cpu_count())
