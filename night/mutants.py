"""Undo one change at a time; the test named for it must then fail."""
import subprocess
import sys
from pathlib import Path

NAN = ("src/state/manager.rs", ".any(f64::is_nan)", ".any(|_| false)",
       ["--test", "field_index_registrations", "a_range_with_a_nan_bound_is_refused"])
FORGET = ("src/state/manager.rs", "        self.field_indexes.read().forget_values();\n", "",
          ["--lib", "registering_a_fresh_field_index_again_reads_no_record"])
LENGTH = ("src/state/field_index.rs",
          "        let encoded = encoded.get(..usize::try_from(u64::from_le_bytes(*len)).ok()?)?;\n",
          "        let _ = len;\n", ["--lib", "a_file_with_values_loads_as_registrations"])
LIMIT = ("src/store.rs", "MAX_UNSAVED_UPDATES: u32 = 10_000", "MAX_UNSAVED_UPDATES: u32 = 1_000_000",
         ["--test", "sync_skips_unchanged_metadata", "ten_thousand_updates"])
DROP = ("src/store.rs", "if let Err(error) = self.checkpoint() {", "if let Err(error) = self.sync() {",
        ["--test", "sync_skips_unchanged_metadata", "a_drop_saves_what_a_sync_left"])
SETS = {"102": [NAN, FORGET, LENGTH], "99": [LIMIT, DROP], "joined": [LIMIT, DROP]}

survived = []
for path, old, new, test in SETS[sys.argv[1].rsplit("-", 1)[1]]:
    source = Path(path).read_text()
    assert source.count(old) == 1, (path, old)
    Path(path).write_text(source.replace(old, new))
    run = subprocess.run(["cargo", "test", *test], capture_output=True, text=True)
    Path(path).write_text(source)
    built = "running 1 test" in run.stdout
    failed = built and run.returncode != 0
    print("MUTANT", test[-1], "fails without the change" if failed else "SURVIVED or not built", flush=True)
    if not failed:
        survived.append(test[-1])
        print(run.stdout[-1500:], run.stderr[-1500:])
sys.exit(bool(survived))
