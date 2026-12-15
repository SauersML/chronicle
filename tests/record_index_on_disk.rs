//! `records.idx` lets an open skip the part of the log it covers. Whatever
//! happens to that file, a store answers as it would without it, and damage
//! to an old record is an error wherever it is read.

use chronicle::{RecordId, RecordInput, Sequence, StateOperation, StateRegistration, StateStrategy, Store, StoreConfig, StoreError};
use std::fs;
use std::path::Path;
use tempfile::TempDir;

fn config(path: &Path) -> StoreConfig {
    StoreConfig { path: path.to_path_buf(), blob_cache_size: 10, create_if_missing: true }
}

fn open(path: &Path) -> Store {
    Store::open_or_create(config(path)).unwrap()
}

/// More log than a closing store leaves to the next open's scan.
fn fill(store: &Store, records: usize) {
    if store.current_branch().head == Sequence(0) {
        store
            .register_state(StateRegistration {
                id: "items".into(),
                strategy: StateStrategy::AppendLog { delta_snapshot_every: 10, full_snapshot_every: 5 },
                initial_value: None,
            })
            .unwrap();
    }
    for n in 0..records {
        store.append(RecordInput::raw("message", format!("message {n} {}", "x".repeat(20_000)).into_bytes())).unwrap();
        store.update_state("items", StateOperation::Append(format!("{n}").into_bytes())).unwrap();
    }
}

/// What a store answers through the record index.
fn answers(store: &Store) -> (u64, Vec<RecordId>, Vec<(RecordId, Sequence)>, Option<Vec<u8>>, u64) {
    let range = store.query_range(Some(Sequence(5)), None, 1000, true, None).unwrap();
    (
        store.stats().unwrap().record_count,
        store.get_records_by_type("message").unwrap(),
        range.into_iter().map(|record| (record.id, record.sequence)).collect(),
        store.get_state("items").unwrap(),
        store.verify().unwrap(),
    )
}

fn copy(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        if entry.file_type().unwrap().is_file() && entry.file_name() != "LOCK" {
            fs::copy(entry.path(), to.join(entry.file_name())).unwrap();
        }
    }
}

#[test]
fn a_store_answers_the_same_with_without_or_with_a_damaged_index() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    fill(&open(&path), 100);
    let index = path.join("records.idx");
    let saved = fs::read(&index).expect("a closed store of this size has saved its index");
    let expected = answers(&open(&path));

    fs::remove_file(&index).unwrap();
    assert_eq!(answers(&open(&path)), expected);
    assert!(index.exists(), "a store without the file writes it again");

    for damaged in [Vec::new(), b"not an index".to_vec(), saved[..saved.len() / 2].to_vec(), {
        let mut flipped = saved.clone();
        flipped[saved.len() / 2] ^= 1;
        flipped
    }] {
        fs::write(&index, damaged).unwrap();
        assert_eq!(answers(&open(&path)), expected);
    }
}

#[test]
fn a_crash_after_the_index_was_saved_loses_nothing() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    fill(&open(&path), 100);

    // Records past the index and past the last checkpoint, then no close.
    let store = open(&path);
    fill(&store, 7);
    let expected = answers(&store);
    let crashed = dir.path().join("crashed");
    copy(&path, &crashed);
    drop(store);
    assert_eq!(answers(&open(&crashed)), expected);

    // The same with a torn last record.
    let torn = dir.path().join("torn");
    copy(&crashed, &torn);
    let log = torn.join("records.log");
    let whole = open(&torn).append(RecordInput::raw("message", vec![1; 500])).unwrap().id;
    let len = fs::metadata(&log).unwrap().len();
    fs::OpenOptions::new().write(true).open(&log).unwrap().set_len(len - 9).unwrap();
    let store = open(&torn);
    assert_eq!(store.recovery().expect("the open cuts the torn record").valid_records, expected.0);
    assert_eq!(answers(&store), expected);
    assert_eq!(store.append(RecordInput::raw("message", vec![2])).unwrap().id, whole);
}

#[test]
fn an_index_beside_an_older_copy_of_the_log_is_not_believed() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    fill(&open(&path), 60);
    let older = dir.path().join("older");
    copy(&path, &older);
    let expected = answers(&open(&older));
    fill(&open(&path), 60);
    // Restoring the older files leaves the newer index in place.
    let newer_index = fs::read(path.join("records.idx")).unwrap();
    fs::write(older.join("records.idx"), newer_index).unwrap();
    assert_eq!(answers(&open(&older)), expected);
}

#[test]
fn damage_to_an_indexed_record_is_an_error_where_it_is_read() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = open(&path);
    fill(&store, 100);
    let ids = store.get_records_by_type("message").unwrap();
    drop(store);

    let log = path.join("records.log");
    let mut bytes = fs::read(&log).unwrap();
    let at = bytes.windows(10).position(|window| window == b"message 5 ").unwrap();
    bytes[at + 50] ^= 1;
    fs::write(&log, bytes).unwrap();

    let store = open(&path);
    assert!(matches!(store.get_record(ids[5]), Err(StoreError::ChecksumMismatch { .. })));
    assert!(store.get_records(&ids).is_err());
    assert!(store.query_range(None, None, 1000, false, None).is_err());
    assert_eq!(store.get_record(ids[6]).unwrap().unwrap().id, ids[6]);
    let error = store.verify().unwrap_err();
    assert!(matches!(error, StoreError::Corruption(_)), "{error:?}");
    assert!(error.to_string().contains("records.log is damaged"), "{error}");
    drop(store);

    // A record's checksum covers its payload only. Where one of the fields
    // before it changed, the index tells: bytes 14, 22 and 40 of a record are
    // in its sequence, its branch and its type.
    let damaged = fs::read(&log).unwrap();
    for field in [14, 22, 40] {
        let mut bytes = damaged.clone();
        bytes[at + 50] ^= 1;
        bytes[at - 52 + field] ^= 1;
        fs::write(&log, bytes).unwrap();
        let store = open(&path);
        for error in [
            store.get_record(ids[5]).map(drop).unwrap_err(),
            store.get_records(&ids).map(drop).unwrap_err(),
            store.query_range(None, None, 1000, false, None).map(drop).unwrap_err(),
            store.verify().map(drop).unwrap_err(),
        ] {
            assert!(matches!(error, StoreError::Corruption(_)), "byte {field}: {error:?}");
        }
    }
    fs::write(&log, damaged).unwrap();

    // Without the index an open reads that record, and refuses the store.
    fs::remove_file(path.join("records.idx")).unwrap();
    assert!(matches!(Store::open(config(&path)), Err(StoreError::Corruption(_))));
}

#[test]
fn an_index_damaged_under_an_open_store_never_answers_with_another_record() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    fill(&open(&path), 100);
    let store = open(&path);
    let expected = answers(&store);
    let ids = &expected.1;
    let index = path.join("records.idx");
    let saved = fs::read(&index).unwrap();

    // A row is an ID, an offset and 16 more bytes, then their checksum. Give
    // one record's row the offset of another whole record.
    let rows = 16 + u32::from_le_bytes(saved[4..8].try_into().unwrap()) as usize;
    let row_of = |id: RecordId| {
        (rows..saved.len()).step_by(36).find(|at| saved[*at..*at + 8] == id.0.to_le_bytes()).unwrap()
    };
    let (row, other) = (row_of(ids[5]), row_of(ids[7]));
    let mut damaged = saved.clone();
    damaged.copy_within(other + 8..other + 16, row + 8);
    let mut resealed = damaged.clone();
    let checksum = crc32fast::hash(&resealed[row..row + 32]);
    resealed[row + 32..row + 36].copy_from_slice(&checksum.to_le_bytes());

    for bytes in [&damaged, &resealed] {
        fs::write(&index, bytes).unwrap();
        for error in [
            store.get_record(ids[5]).map(drop).unwrap_err(),
            store.get_records(ids).map(drop).unwrap_err(),
            store.query_range(None, None, 1000, false, None).map(drop).unwrap_err(),
            store.verify().map(drop).unwrap_err(),
        ] {
            assert!(matches!(error, StoreError::Corruption(_)), "{error:?}");
        }
        assert_eq!(store.get_record(ids[6]).unwrap().unwrap().id, ids[6]);
    }
    drop(store);
    assert_eq!(answers(&open(&path)), expected);
}
