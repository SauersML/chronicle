//! A store that names a format feature seals its new records: their checksum
//! covers their head and links too, so damage there is noticed. What an
//! earlier release wrote reads as before.

use chronicle::{
    PayloadEncoding, RecordId, RecordInput, StateOperation, StateRegistration, StateStrategy, Store, StoreConfig,
    StoreError,
};
use std::fs;
use std::ops::Range;
use std::path::Path;
use tempfile::TempDir;

const SEALED: u8 = 1;
/// Of a record without a type, a payload or links.
const SHORTEST: usize = 53;

fn open(path: &Path) -> chronicle::Result<Store> {
    Store::open_or_create(StoreConfig { path: path.into(), blob_cache_size: 10, create_if_missing: true })
}

fn register(store: &Store, id: &str, strategy: StateStrategy) {
    store.register_state(StateRegistration { id: id.into(), strategy, initial_value: None }).unwrap();
}

fn set(store: &Store, id: &str, value: &str) {
    store.update_state(id, StateOperation::Set(value.into())).unwrap();
}

/// Records of each encoding, with and without links, and last no state change.
fn fill(store: &Store, id: &str) {
    let linked = RecordInput { caused_by: vec![RecordId(1)], linked_to: vec![RecordId(1), RecordId(2)], ..note("[1]") };
    store.append(RecordInput::raw("message", b"hello".to_vec())).unwrap();
    set(store, id, "[1,2,3]");
    store.append(linked).unwrap();
    store.append(note("[2]")).unwrap();
}

fn note(json: &str) -> RecordInput {
    RecordInput { encoding: PayloadEncoding::Json, ..RecordInput::raw("note", json.into()) }
}

fn log_of(path: &Path) -> Vec<u8> {
    fs::read(path.join("records.log")).unwrap()
}

fn features(path: &Path) -> u64 {
    let manifest = fs::read(path.join("MANIFEST")).unwrap();
    manifest.get(5..13).map_or(0, |bits| u64::from_le_bytes(bits.try_into().unwrap()))
}

/// Where each record of `log` is.
fn records(log: &[u8]) -> Vec<Range<usize>> {
    let number = |at: usize, len: usize| log[at..at + len].iter().rev().fold(0, |n, byte| n << 8 | *byte as usize);
    let (mut at, mut found) = (0, Vec::new());
    while at < log.len() {
        let start = at;
        at += 40 + number(at + 38, 2);
        at += 5 + number(at + 1, 4);
        for _ in ["caused by", "linked to"] {
            at += 2 + 8 * number(at, 2);
        }
        at += 4;
        found.push(start..at);
    }
    found
}

/// Every record as the store reads it.
fn read(store: &Store) -> Vec<String> {
    store.query_range(None, None, 1000, false, None).unwrap().iter().map(|record| format!("{record:?}")).collect()
}

/// Copies of a store as it was, with another log.
struct Images {
    dir: TempDir,
    made: usize,
}

const FILES: [&str; 5] = ["MANIFEST", "state.bin", "state.journal", "state-indexes.bin", "branches.bin"];

impl Images {
    fn of(store: &Path) -> Self {
        let dir = TempDir::new().unwrap();
        for file in FILES.iter().filter(|file| store.join(file).exists()) {
            fs::copy(store.join(file), dir.path().join(file)).unwrap();
        }
        Images { dir, made: 0 }
    }

    fn open(&mut self, log: &[u8]) -> chronicle::Result<Store> {
        self.made += 1;
        let path = self.dir.path().join(self.made.to_string());
        fs::create_dir_all(path.join("blobs")).unwrap();
        for file in FILES.iter().filter(|file| self.dir.path().join(file).exists()) {
            fs::copy(self.dir.path().join(file), path.join(file)).unwrap();
        }
        fs::write(path.join("records.log"), log).unwrap();
        let store = open(&path);
        if store.is_err() {
            assert!(log_of(&path) == log, "a refused log stays as it is");
        }
        store
    }

    /// Change each byte of the records at `sealed`, the log's last ones.
    fn damage(&mut self, log: &[u8], sealed: &[Range<usize>]) {
        let last = sealed.last().unwrap();
        for at in sealed[0].start..last.end {
            let mut damaged = log.to_vec();
            damaged[at] ^= 1 << (at % 8);
            match self.open(&damaged) {
                Ok(store) => {
                    // As a torn one, which it can't be told from.
                    let dropped = store.recovery().map(|recovery| recovery.dropped_bytes as usize);
                    assert!(last.contains(&at) && dropped == Some(last.len()), "byte {at}: {dropped:?}");
                }
                Err(error) => {
                    assert!(!last.contains(&at) && matches!(error, StoreError::Corruption(_)), "byte {at}: {error}");
                }
            }
        }
    }
}

#[test]
fn a_store_that_names_a_feature_notices_every_damaged_byte() {
    let dir = TempDir::new().unwrap();
    let store = open(dir.path()).unwrap();
    register(&store, "table", StateStrategy::Patch);
    fill(&store, "table");
    store.sync().unwrap();
    let log = log_of(dir.path());
    let all = records(&log);
    assert_eq!(all.len(), 4);
    assert!(all.iter().all(|record| log[record.start + 5] == SEALED));
    Images::of(dir.path()).damage(&log, &all);
}

#[test]
fn an_old_store_reads_as_before_and_seals_what_comes_after_the_feature() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    {
        let store = open(&path).unwrap();
        register(&store, "mode", StateStrategy::Snapshot);
        fill(&store, "mode");
        fill(&store, "mode");
    }
    let old = log_of(&path);
    let before = records(&old);
    assert!(before.iter().all(|record| old[record.start + 5] == 0) && features(&path) == 0);
    let expected = read(&open(&path).unwrap());

    // No release read this byte, so damage there keeps no store from opening.
    let mut log = old.clone();
    for (n, record) in before.iter().enumerate() {
        log[record.start + 5] = [SEALED, 7][n % 2];
    }
    fs::write(path.join("records.log"), &log).unwrap();
    {
        let store = open(&path).unwrap();
        assert_eq!(read(&store), expected);
        store.append(note("[3]")).unwrap();
        assert_eq!(features(&path), 0);
        register(&store, "table", StateStrategy::Patch);
    }
    assert_eq!(features(&path), 2 | 16 | 32);
    assert_eq!(read(&open(&path).unwrap())[..expected.len()], expected);
    let mut unsealed = Images::of(&path);
    fill(&open(&path).unwrap(), "table");
    let mixed = log_of(&path);
    assert!(mixed.starts_with(&log), "what was there stays as it is");
    let all = records(&mixed);
    let flags = all[before.len()..].iter().map(|record| mixed[record.start + 5]).collect::<Vec<_>>();
    assert_eq!(flags, [0, SEALED, SEALED, SEALED, SEALED]);

    let sealed = &all[before.len() + 1..];
    let store = open(&path).unwrap();
    assert_eq!(store.get_state("table").unwrap().unwrap(), b"[1,2,3]");
    assert_eq!(read(&store).len(), all.len());
    drop(store);
    Images::of(&path).damage(&mixed, sealed);

    // The first sealed record, cut off by a power cut.
    let first = &mixed[sealed[0].clone()];
    for left in 1..first.len() {
        let front = [&first[..left], &vec![0; first.len() - left][..]].concat();
        if front != first {
            let opened = unsealed.open(&[&mixed[..sealed[0].start], &front, &[0; 600]].concat()).unwrap();
            assert_eq!(read(&opened).len(), before.len() + 1, "{left} bytes are left");
        }
    }
}

#[test]
fn the_front_of_a_sealed_record_goes_at_the_end_and_refuses_the_open_before_others() {
    let dir = TempDir::new().unwrap();
    let store = open(dir.path()).unwrap();
    register(&store, "table", StateStrategy::Patch);
    // Behind the first, an open knows that a record has to be sealed.
    store.append(RecordInput::raw("message", b"raw".to_vec())).unwrap();
    store.append(note("[1]")).unwrap();
    store.append(RecordInput::raw("message", b"raw".to_vec())).unwrap();
    store.append(note("[2]")).unwrap();
    store.sync().unwrap();
    let log = log_of(dir.path());
    let all = records(&log);
    let mut images = Images::of(dir.path());
    for (n, record) in all.iter().enumerate() {
        let whole = &log[record.clone()];
        for left in 1..whole.len() {
            let front = [&whole[..left], &vec![0; whole.len() - left][..]].concat();
            if front == whole {
                continue;
            }
            for zeros in [0, 600] {
                let opened = images.open(&[&log[..record.start], &front, &vec![0; zeros]].concat()).unwrap();
                assert_eq!(read(&opened).len(), n, "{left} bytes of record {n} are left");
                assert!(opened.recovery().is_some());
            }
        }
    }
    // Five bytes of it with zeros are a whole record of an earlier release.
    let front = [&log[..5], &[0; SHORTEST - 5]].concat();
    let refused = images.open(&[&log[..all[2].end], &front, &log[all[3].clone()]].concat());
    assert!(matches!(refused, Err(StoreError::Corruption(_))), "{:?}", refused.err());
}

/// A crash can't leave it, so cutting it off would lose what someone wrote.
#[test]
fn a_whole_record_that_is_not_sealed_behind_sealed_ones_is_refused() {
    let dir = TempDir::new().unwrap();
    let [path, other] = ["store", "other"].map(|name| dir.path().join(name));
    {
        let store = open(&path).unwrap();
        register(&store, "table", StateStrategy::Patch);
        fill(&store, "table");
        let other = open(&other).unwrap();
        (0..9).for_each(|n| drop(other.append(note(&n.to_string())).unwrap()));
    }
    let foreign = log_of(&other);
    let last = records(&foreign).pop().unwrap();
    let refused = Images::of(&path).open(&[log_of(&path), foreign[last].to_vec()].concat());
    assert!(matches!(refused, Err(StoreError::Corruption(_))), "{:?}", refused.err());
}

#[test]
fn an_empty_sealed_record_stays_at_the_end() {
    let dir = TempDir::new().unwrap();
    {
        let store = open(dir.path()).unwrap();
        register(&store, "table", StateStrategy::Patch);
        store.append(note("")).unwrap();
    }
    let store = open(dir.path()).unwrap();
    assert!(store.recovery().is_none() && read(&store).len() == 1);
}

/// A release before sealed records cuts them off, so none may be written
/// while the MANIFEST still lets it in.
#[test]
fn no_record_is_sealed_while_the_manifest_cannot_say_so() {
    let dir = TempDir::new().unwrap();
    let store = open(dir.path()).unwrap();
    store.append(note("[1]")).unwrap();
    let [manifest, aside] = ["MANIFEST", "aside"].map(|name| dir.path().join(name));
    fs::rename(&manifest, &aside).unwrap();
    fs::create_dir(&manifest).unwrap();
    let strategy = StateStrategy::Patch;
    let refused = store.register_state(StateRegistration { id: "table".into(), strategy, initial_value: None });
    assert!(matches!(refused, Err(StoreError::Io(_))), "{refused:?}");
    fs::remove_dir(&manifest).unwrap();
    fs::rename(&aside, &manifest).unwrap();
    store.append(note("[2]")).unwrap();
    assert_eq!(features(dir.path()), 0);

    register(&store, "table", StateStrategy::Patch);
    store.append(note("[3]")).unwrap();
    assert_eq!(features(dir.path()) & 32, 32);
    let log = log_of(dir.path());
    assert_eq!(records(&log).iter().map(|record| log[record.start + 5]).collect::<Vec<_>>(), [0, 0, SEALED]);
}

/// Nor may a power cut leave one with a MANIFEST that lets it in. This runs
/// itself again under `strace`, which shows the calls in their order.
#[cfg(target_os = "linux")]
#[test]
fn the_manifest_is_on_the_disk_before_the_first_sealed_record() {
    const TEST: &str = "the_manifest_is_on_the_disk_before_the_first_sealed_record";
    const STORE: &str = "SEALED_RECORDS_STORE";
    if let Some(path) = std::env::var_os(STORE) {
        let store = open(path.as_ref()).unwrap();
        register(&store, "job/mode", StateStrategy::Snapshot);
        set(&store, "job/mode", "1");
        // Names the feature and writes a record that needs it, in one call.
        store.end_states("job").unwrap();
        return;
    }
    let dir = TempDir::new().unwrap();
    let path = fs::canonicalize(dir.path()).unwrap().join("store");
    let trace = dir.path().join("trace");
    let run = std::process::Command::new("strace")
        .args(["-f", "-y", "-s", "6", "-e", "trace=write,rename,renameat,renameat2,fsync", "-o"])
        .arg(&trace)
        .arg(std::env::current_exe().unwrap())
        .args(["--exact", TEST])
        .env(STORE, &path)
        .output();
    let run = match run {
        Ok(run) => run,
        Err(error) => {
            assert!(std::env::var_os("CI").is_none(), "strace doesn't run: {error}");
            return;
        }
    };
    assert!(run.status.success(), "{}", String::from_utf8_lossy(&run.stderr));
    let trace = fs::read_to_string(&trace).unwrap();
    let calls: Vec<&str> = trace.lines().collect();
    let sealed = calls.iter().position(|call| call.contains(r#"records.log>, "REC\0\1\1""#)).expect("no sealed record");
    let renames = |calls: &[&str]| {
        let names = calls.iter().enumerate().filter(|(_, call)| call.contains("rename") && call.contains("/MANIFEST\""));
        names.map(|(n, _)| n).collect::<Vec<_>>()
    };
    let named = renames(&calls[..sealed]);
    assert_eq!(named.len(), 2, "one by the create, and one that names the feature: {calls:#?}");
    assert_eq!(renames(&calls).len(), 2, "none comes later");
    let directory = format!("<{}>)", path.display());
    let between = &calls[named[1]..sealed];
    assert!(between.iter().any(|call| call.contains("fsync(") && call.contains(&directory)), "{between:#?}");
}

/// A power cut can undo the rename where a directory can't be synced. The log
/// says what the MANIFEST lost, however much of it the saved index covers.
#[test]
fn a_manifest_that_lost_its_features_names_sealed_records_again() {
    for size in [10, 2 << 20] {
        let dir = TempDir::new().unwrap();
        {
            let store = open(dir.path()).unwrap();
            register(&store, "table", StateStrategy::Patch);
            fill(&store, "table");
            store.append(RecordInput::raw("message", vec![1; size])).unwrap();
        }
        assert_eq!(dir.path().join("records.idx").exists(), size > 10, "the premise: only the large one has an index");
        fs::write(dir.path().join("MANIFEST"), b"RST\0\x01").unwrap();
        let store = open(dir.path()).unwrap();
        assert_eq!(features(dir.path()) & 32, 32);
        assert!(store.recovery().is_none() && read(&store).len() == 5);
        store.append(note("[3]")).unwrap();
        let log = log_of(dir.path());
        assert!(records(&log).iter().all(|record| log[record.start + 5] == SEALED));
    }
}
