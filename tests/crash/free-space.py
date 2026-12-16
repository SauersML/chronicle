# Makes room on a GitHub runner for a store of a host's size, by deleting tools that no job here uses.
import os, shutil
assert os.environ.get("GITHUB_ACTIONS") == "true", "only for a GitHub runner"
for path in ("/usr/share/dotnet", "/usr/local/lib/android", "/opt/ghc", "/usr/local/.ghcup", "/opt/hostedtoolcache/CodeQL", "/usr/share/swift"):
    shutil.rmtree(path, ignore_errors=True)
