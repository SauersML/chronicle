"""Undoes one rule at a time and expects the named test to fail. Exits 1 if one still passes, doesn't compile,
or its place isn't found exactly once."""
import re, subprocess, sys
from pathlib import Path

MUTANTS = [
    ('without the repair',
     'src/records/log.rs',
     '            if next == [0] {',
     '            if false {',
     'the_front_of_a_record_before_zeros_is_no_record'),
    ('an empty record with others behind it is cut',
     'src/records/log.rs',
     '            if next == [0] {',
     '            if true {',
     'the_front_of_a_record_before_zeros_is_no_record'),
    ('an empty raw record that was synced is cut',
     'src/records/log.rs',
     'if record.encoding != PayloadEncoding::Raw && record',
     'if record',
     'the_front_of_a_record_before_zeros_is_no_record'),
    ('a front behind a torn record counts as a whole one',
     'src/records/log.rs',
     'match Self::read_record_bounded(file, candidate, file_size) {',
     'match { file.seek(SeekFrom::Start(candidate))?; Self::read_record_inner(file, Some(file_size - candidate)) } {',
     'the_front_of_a_record_before_zeros_is_no_record'),
]

bad = 0
for what, name, old, new, test, *file in MUTANTS:
    if sys.argv[1:] and not any(words in what for words in sys.argv[1:]):
        continue
    file = (file or ["torn_tail_recovery"])[0]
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
