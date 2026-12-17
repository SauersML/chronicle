"""Undoes one repair at a time and expects the named test to fail. Exits 1 if one
still passes, doesn't compile, or its place isn't found exactly once."""
import re, subprocess, sys
from pathlib import Path

LOG = "src/records/log.rs"
ZEROS = ("the_front_of_a_record_before_zeros_is_no_record", "torn_tail_recovery")
ENDS = "matches!(log.inner.fill_buf()?.first(), None | Some(0))"
CHECK = "match Self::check_record(&mut reader, file_size) {\n"
MUTANTS = [
    ("without the repair", LOG, ENDS, "false", *ZEROS),
    ("an empty record with others behind it is cut", LOG, ENDS, "true", *ZEROS),
    ("an empty raw record that was synced is cut", LOG,
     "if record.encoding != PayloadEncoding::Raw\n            && record.payload.is_empty()", "if record.payload.is_empty()", *ZEROS),
    ("a front behind a torn record counts as a whole one", LOG, CHECK + " " * 28 + "Ok(rec) => {",
     "match Self::read_record_inner(&mut reader, Some(file_size - candidate)) {\n"
     + " " * 28 + "Ok(rec) => {", *ZEROS),
    ("the loop has the line from #95", LOG, CHECK + " " * 16 + "Ok(record) => {",
     "match Self::read_record_inner(&mut reader, Some(file_size - valid_len)) {\n"
     + " " * 16 + "Ok(record) => {", *ZEROS),
]

bad = 0
for what, name, old, new, test, *file in MUTANTS:
    if sys.argv[1:] and not any(words in what for words in sys.argv[1:]):
        continue
    file = (file or ["list_places"])[0]
    path = Path(name)
    text = path.read_text(encoding="utf-8")
    if text.count(old) != 1:
        print(f"NOT FOUND ({text.count(old)} times): {what}")
        bad += 1
        continue
    path.write_text(text.replace(old, new), encoding="utf-8")
    try:
        where = ["--lib"] if file == "lib" else ["--test", file]
        run = subprocess.run(["cargo", "test", *where, "--", "--exact", test],
                             capture_output=True, text=True)
    finally:
        path.write_text(text, encoding="utf-8")
    out = run.stdout + run.stderr
    if f"test {test} ... FAILED" in out:
        why = re.search(r"panicked at [^\n]*\n[^\n]*", out)
        print(f"red, as it should be: {what}: {why.group(0) if why else ''}"[:400])
    else:
        bad += 1
        print(f"NOT CAUGHT: {what} ({test})\n{out[-1500:]}")
sys.exit(bool(bad))
