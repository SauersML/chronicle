"""Take the index save out of the short sync, and expect its test to fail."""
import subprocess
path, test = "src/store.rs", "a_sync_that_leaves_the_state_files_still_saves_the_index"
line = "            self.log.sync()?;\n            self.index.save(RecordIndex::BLOCK_LOG_BYTES);\n"
whole = open(path).read()
assert whole.count(line) == 1
open(path, "w").write(whole.replace(line, "            self.log.sync()?;\n"))
run = subprocess.run(["cargo", "test", "--test", "record_index_on_disk", "--", "--exact", test], capture_output=True, text=True)
out = run.stdout + run.stderr
print("\n".join(l for l in out.splitlines() if "panicked" in l or "test result" in l or "error" in l))
assert "saved() > before" in out and "test result: FAILED" in out, "the test did not fail"
print("OK: without the save, the test fails")
