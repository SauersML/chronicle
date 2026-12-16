//! A writer killed while it writes a block of `records.idx` loses no record,
//! and the next open replaces what the block left.
#![cfg(unix)]

use chronicle::{RecordId, RecordInput, Store, StoreConfig};
use std::fs::{self, File};
use std::os::unix::fs::FileExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use tempfile::TempDir;

/// A row holds its record's type, so a long one makes a block of 8,192 rows
/// 33 MB, which takes long enough to write that a kill lands inside.
const TYPE_BYTES: usize = 4_000;

fn open(path: &Path) -> Store {
    Store::open_or_create(StoreConfig { path: path.to_path_buf(), blob_cache_size: 10, create_if_missing: true }).unwrap()
}

/// How many whole blocks the file starts with, and the bytes after them.
fn blocks(index: &[u8]) -> (usize, usize) {
    let (mut whole, mut at) = (0, 0);
    while let Some(len) = index.get(at + 4..at + 8) {
        let end = at + 12 + u32::from_le_bytes(len.try_into().unwrap()) as usize;
        if end > index.len() {
            break;
        }
        (whole, at) = (whole + 1, end);
    }
    (whole, index.len() - at)
}

/// Runs only in the child that the test below starts.
#[test]
fn writer() {
    let Some(path) = std::env::var_os("CHRONICLE_INDEX_WRITER") else {
        return;
    };
    let path = Path::new(&path);
    let store = open(path);
    let returned = File::create(path.join("returned")).unwrap();
    let kind = "t".repeat(TYPE_BYTES);
    loop {
        let id = store.append(RecordInput::raw(&kind, vec![7])).unwrap().id.0;
        returned.write_all_at(&id.to_le_bytes(), 0).unwrap();
        if id % 512 == 0 {
            store.sync().unwrap();
        }
    }
}

#[test]
fn a_kill_inside_the_write_of_a_block_loses_nothing() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let index = path.join("records.idx");
    drop(open(&path));

    let mut cut = 0;
    for round in 0..6 {
        let len = || fs::metadata(&index).map_or(0, |file| file.len());
        let before = len();
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "writer", "--nocapture"])
            .env("CHRONICLE_INDEX_WRITER", &path)
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let started = Instant::now();
        while len() == before {
            assert!(started.elapsed() < Duration::from_secs(120), "the writer saved no block");
        }
        std::thread::sleep(Duration::from_micros(700 * round));
        child.kill().unwrap();
        child.wait().unwrap();

        let (whole, rest) = blocks(&fs::read(&index).unwrap());
        println!("round {round}: {whole} whole blocks, then {rest} bytes of one");
        cut += usize::from(rest > 0);
        let returned = u64::from_le_bytes(fs::read(path.join("returned")).unwrap().try_into().unwrap());

        let store = open(&path);
        let records = store.stats().unwrap().record_count;
        assert!(records >= returned, "{records} records of {returned} that returned");
        for id in (1..=records).map(RecordId) {
            assert_eq!(store.get_record(id).unwrap().unwrap().id, id);
        }
        assert_eq!(store.get_records_by_type(&"t".repeat(TYPE_BYTES)).len() as u64, records);
        drop(store);
        assert_eq!(blocks(&fs::read(&index).unwrap()).1, 0, "the cut block is still there");
    }
    // Elsewhere a signal may wait until the write is done.
    assert!(cut > 0 || !cfg!(target_os = "linux"), "no kill landed inside a write");
}
