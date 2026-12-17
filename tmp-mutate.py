"""Undo one part of a fix at a time: the test made for it must then fail."""
import pathlib
import subprocess
import sys

STORAGE, MANAGER, CACHE = "src/blobs/storage.rs", "src/state/manager.rs", "src/state/cache.rs"
OLD_RECORD = "a_list_with_a_record_from_before_0_3_is_walked_once_to_find_it"
WRITE = "a_write_that_reads_a_lists_items_holds_up_no_reader"
LENGTH = "a_damaged_content_len_is_an_error_in_either_form"
CASES = [
    ("whole length unchecked", STORAGE, LENGTH,
     "if around + header.content_len == header.file_len {", "if around > 0 {"),
    ("chunked length unchecked", STORAGE, LENGTH,
     "return Ok(Some(Self::read_chunk_list(&path, &mut file, header)?.len));",
     "let _ = &mut file; return Ok(Some(header.content_len));"),
    ("a second walk before the value is read", MANAGER, OLD_RECORD,
     "            && not_by_item != Some(head.head_offset)\n", ""),
    ("a walk although the value is cached", MANAGER, OLD_RECORD,
     "self.log.as_ref().filter(|_| !materialized)", "self.log.as_ref().filter(|_| !materialized || true)"),
    ("one read per ordinal", CACHE, "ordinals_are_read_by_run",
     "ordinals[b] - ordinals[a] <= 1", "ordinals[b] - ordinals[a] < 1"),
    ("the write reads under the cache's lock", MANAGER, WRITE,
     '        self.run_test_hook("write: cached items read");\n',
     '        self.run_test_hook("write: cached items read");\n'.replace("self.", "let _held = self.items_cache.write();\n        #[cfg(test)]\n        self.")),
    ("a failed read is remembered", CACHE, WRITE,
     "self.canonical_items()?.map(Arc::new)", "self.canonical_items().unwrap_or(None).map(Arc::new)"),
]


def passes(test):
    run = subprocess.run(["cargo", "test", "--lib", test], capture_output=True, text=True)
    out = run.stdout + run.stderr
    assert "error: could not compile" not in out, out[-3000:]
    assert "running 1 test" in out, out[-3000:]
    return run.returncode == 0, out


for test in sorted({case[2] for case in CASES}):
    good, out = passes(test)
    print("unchanged:", test, "passes" if good else "FAILS\n" + out[-3000:], flush=True)
missed = 0
for name, file, test, old, new in CASES:
    path = pathlib.Path(file)
    text = path.read_text()
    assert text.count(old) == 1, (name, text.count(old))
    path.write_text(text.replace(old, new))
    good, out = passes(test)
    path.write_text(text)
    why = next((line for line in out.splitlines() if "panicked at" in line), "")
    print("MISSED:" if good else "caught:", name, "|", why, flush=True)
    missed += good
sys.exit(missed > 0)
