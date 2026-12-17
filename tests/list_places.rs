//! A `List` state writes its items once: its full copies and a `Set` of the
//! whole list name the places in the log where the items already stand. Every
//! read, at every moment and on every branch, must give the bytes that an
//! `AppendLog` with the same writes gives.

use chronicle::types::Copied;
use chronicle::{
    BranchId, Sequence, StateOperation, StateRegistration, StateStrategy, Store, StoreConfig, StoreError,
};
use std::io::{Seek, SeekFrom, Write};
use std::path::Path;
use tempfile::TempDir;

const APPEND_LOG: StateStrategy = StateStrategy::AppendLog { delta_snapshot_every: 7, full_snapshot_every: 3 };

fn config(path: &Path) -> StoreConfig {
    StoreConfig { path: path.to_path_buf(), blob_cache_size: 4, create_if_missing: true }
}

fn create(path: &Path, strategy: StateStrategy) -> Store {
    let store = Store::create(config(path)).unwrap();
    let id = "s".to_string();
    store.register_state(StateRegistration { id, strategy, initial_value: None }).unwrap();
    store
}

/// xorshift.
struct Dice(u64);

impl Dice {
    fn roll(&mut self, bound: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % bound.max(1) as u64) as usize
    }
}

fn item(n: usize) -> String {
    format!(r#"{{"n":{n},"text":"{}"}}"#, "abcdefgh".repeat(n % 9))
}

/// The items of a list as text.
fn split(list: &[u8]) -> Vec<String> {
    let items: Vec<&serde_json::value::RawValue> = serde_json::from_slice(list).unwrap();
    items.iter().map(|item| item.get().to_string()).collect()
}

fn list(items: &[String]) -> Vec<u8> {
    format!("[{}]", items.join(",")).into_bytes()
}

fn write(store: &Store, operation: StateOperation) -> Sequence {
    store.update_state("s", operation).unwrap().sequence
}

fn append(store: &Store, items: std::ops::Range<usize>) -> Sequence {
    write(store, StateOperation::AppendMany(items.map(|n| item(n).into_bytes()).collect()))
}

fn value(store: &Store) -> Vec<u8> {
    store.get_state("s").unwrap().unwrap()
}

/// The stored form of the change that `id` names.
fn stored(store: &Store, record: &chronicle::Record) -> chronicle::StateUpdateRecord {
    chronicle::StateUpdateRecord::decode(&store.get_record(record.id).unwrap().unwrap()).unwrap()
}

/// Every reader of the list agrees with its value.
fn check_readers(store: &Store, expected: &[u8], what: &str) {
    assert!(value(store) == expected, "{what}: the value");
    let items = split(expected);
    assert_eq!(store.get_state_len("s").unwrap(), Some(items.len()), "{what}: length");
    for count in [1, 3, 200, items.len() + 1] {
        let tail = store.get_state_tail("s", count).unwrap().unwrap();
        let from = items.len().saturating_sub(count);
        let own: serde_json::Value = serde_json::from_slice(&list(&items[from..])).unwrap();
        assert!(tail == serde_json::to_vec(&own).unwrap(), "{what}: a tail of {count}");
    }
    let middle = items.len() / 2;
    let slice = store.get_state_slice("s", middle, 5).unwrap().unwrap();
    assert!(slice == list(&items[middle..items.len().min(middle + 5)]), "{what}: a slice");
    let iterated: Vec<_> = store.iter_state_items("s").unwrap().unwrap().map(Result::unwrap).collect();
    assert!(iterated == serde_json::from_slice::<Vec<serde_json::Value>>(expected).unwrap(), "{what}: iterated");
}

#[test]
fn every_moment_on_every_branch_reads_as_its_twin() {
    for seed in 1..=6u64 {
        let dir = TempDir::new().unwrap();
        let paths = [dir.path().join("list"), dir.path().join("twin")];
        let mut stores = [create(&paths[0], StateStrategy::List), create(&paths[1], APPEND_LOG)];
        let mut dice = Dice(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        // For each write its branch and its sequence in both stores.
        let mut moments: Vec<([BranchId; 2], [Sequence; 2])> = Vec::new();
        let mut branches = vec!["main".to_string()];
        let first = [append(&stores[0], 0..2600), append(&stores[1], 0..2600)];
        moments.push((stores.each_ref().map(|s| s.current_branch().id), first));

        for step in 0..260 {
            let what = format!("seed {seed}, step {step}");
            let new = 10_000 + step;
            let len = stores[0].get_state_len("s").unwrap().unwrap();
            let operation = match dice.roll(24) {
                0..=7 => StateOperation::Append(item(new).into_bytes()),
                // Not how serde_json spells it.
                8 => StateOperation::Append(br#"{ "a": 1.0e2, "b": "\u0041" }"#.to_vec()),
                9..=11 => {
                    let batch = (0..=dice.roll(40)).map(|k| item(new * 50 + k).into_bytes());
                    StateOperation::AppendMany(batch.collect())
                }
                12..=15 if len > 0 => {
                    StateOperation::Edit { index: dice.roll(len), new_value: item(new).into_bytes() }
                }
                16 => {
                    let start = dice.roll(len + 2);
                    StateOperation::Redact { start, end: start + dice.roll(30) }
                }
                // The whole list, as a caller that keeps it in memory sets it.
                kind @ 17..=21 => {
                    let mut items = split(&value(&stores[1]));
                    match kind {
                        17 => items.insert(0, item(new)),
                        18 if items.len() > 3 => {
                            let last = items.pop().unwrap();
                            items.swap(0, 2);
                            items.insert(1, last);
                        }
                        19 => items.extend((0..5).map(|k| item(new + k))),
                        20 if !items.is_empty() => {
                            let at = dice.roll(items.len());
                            items[at] = r#"{"c" : [1 , 2]}"#.into();
                        }
                        _ => items.truncate(items.len().saturating_sub(dice.roll(9))),
                    }
                    StateOperation::Set(list(&items))
                }
                22 => StateOperation::Set(b"[ 1,\n2 , {\"x\": 1}]".to_vec()),
                _ => {
                    for store in &stores {
                        store.compact_state("s").unwrap();
                    }
                    StateOperation::Append(b"null".to_vec())
                }
            };
            let sequences = stores.each_ref().map(|store| write(store, operation.clone()));
            moments.push((stores.each_ref().map(|s| s.current_branch().id), sequences));

            match dice.roll(16) {
                0 => {
                    let [list, twin] = stores;
                    drop((list, twin));
                    stores = paths.each_ref().map(|path| Store::open(config(path)).unwrap());
                }
                1 | 2 => stores.iter().for_each(|store| store.clear_state_caches()),
                // A branch at an older moment of this one, and onto it.
                3 => {
                    let here = stores[0].current_branch();
                    let on_it: Vec<_> = moments.iter().filter(|(ids, _)| ids[0] == here.id).collect();
                    if !on_it.is_empty() {
                        let (_, at) = on_it[dice.roll(on_it.len())];
                        let name = format!("b{step}");
                        for (store, at) in stores.iter().zip(at) {
                            store.create_branch_at(&name, &here.name, *at).unwrap();
                            store.switch_branch(&name).unwrap();
                        }
                        branches.push(name);
                    }
                }
                4 => {
                    let name = &branches[dice.roll(branches.len())];
                    stores.iter().for_each(|store| drop(store.switch_branch(name).unwrap()));
                }
                _ => {}
            }
            let expected = value(&stores[1]);
            check_readers(&stores[0], &expected, &what);
        }

        for ([list, twin], [at_list, at_twin]) in &moments {
            let read = stores[0].get_state_at_on(*list, "s", *at_list).unwrap();
            let expected = stores[1].get_state_at_on(*twin, "s", *at_twin).unwrap();
            assert!(read == expected, "seed {seed}: branch {list:?} at {at_list:?}");
        }
        let sizes = paths.each_ref().map(|path| std::fs::metadata(path.join("records.log")).unwrap().len());
        let copies = stores[0].get_records_by_type("state_update").unwrap().into_iter().filter(|&id| {
            let record = stores[0].get_record(id).unwrap().unwrap();
            matches!(stored(&stores[0], &record).operation, StateOperation::List(_))
        });
        let copies = copies.count();
        assert!(copies >= 20 && sizes[0] < sizes[1], "seed {seed}: {copies} copies in places, {sizes:?}");
    }
}

/// What a copy costs: the blocks that changed since the last one, and a few
/// bytes for each other block.
#[test]
fn a_copy_names_the_blocks_that_did_not_change() {
    let dir = TempDir::new().unwrap();
    let store = create(dir.path(), StateStrategy::List);
    append(&store, 0..20_000);
    let size = |record: &chronicle::Record| store.get_record(record.id).unwrap().unwrap().payload.len();
    let first = size(&store.compact_state("s").unwrap().unwrap());
    assert!((120_000..220_000).contains(&first), "{first} bytes for 20,000 places");
    write(&store, StateOperation::Edit { index: 5_000, new_value: b"1".to_vec() });
    append(&store, 0..3);
    let next = size(&store.compact_state("s").unwrap().unwrap());
    assert!((8_000..20_000).contains(&next), "{next} bytes for two changed blocks of twenty");
    let unchanged = size(&store.compact_state("s").unwrap().unwrap());
    assert!(unchanged < 700, "{unchanged} bytes for none");

    // Set whole, with one item more in front, only that item is stored.
    let mut items = split(&value(&store));
    items.insert(0, item(900_000));
    let set = store.update_state("s", StateOperation::Set(list(&items))).unwrap();
    let StateOperation::List(copy) = stored(&store, &set).operation else { panic!("the Set was stored whole") };
    assert_eq!((copy.copied, copy.count, copy.new), (Copied::Set, items.len(), item(900_000).into_bytes()));
    assert!(value(&store) == list(&items));
}

/// The rule for when a copy is due, on a list that only grows.
#[test]
fn a_growing_list_is_copied_by_itself_and_written_once() {
    let dir = TempDir::new().unwrap();
    let store = create(dir.path(), StateStrategy::List);
    let mut given = 0;
    for n in 0..3000 {
        let item = format!(r#"{{"n":{n},"text":"{}"}}"#, "x".repeat(3000));
        given += item.len() as u64;
        write(&store, StateOperation::Append(item.into_bytes()));
        store.get_state_item("s", n).unwrap().unwrap();
    }
    let stats = store.get_compaction_stats("s").unwrap();
    assert!(stats.last_full_snapshot_offset.is_some(), "no copy was taken");
    assert!(stats.ops_since_last_full_snapshot < 512, "{stats:?}");
    assert_eq!(stats.delta_snapshots_since_full + stats.last_delta_snapshot_offset.unwrap_or(0), 0);
    store.sync().unwrap();
    let log = std::fs::metadata(dir.path().join("records.log")).unwrap().len();
    assert!(log < given * 6 / 5, "{log} bytes in the log for {given} bytes of items");
}

/// A state that was a `List` for a time is still read right as an
/// `AppendLog`. Its delta snapshots hold what came after the copy, not what
/// the copy holds.
#[test]
fn an_append_log_goes_on_from_a_list_copy() {
    let dir = TempDir::new().unwrap();
    let store = create(dir.path(), StateStrategy::List);
    append(&store, 0..50);
    store.compact_state("s").unwrap();
    store.update_state_strategy("s", APPEND_LOG).unwrap();
    let mut expected: Vec<String> = (0..50).map(item).collect();
    let mut deltas = 0;
    for n in 50..95 {
        write(&store, StateOperation::Append(item(n).into_bytes()));
        expected.push(item(n));
        deltas = deltas.max(store.get_compaction_stats("s").unwrap().delta_snapshots_since_full);
        store.clear_state_caches();
        check_readers(&store, &list(&expected), &format!("item {n}"));
    }
    assert!(deltas > 0, "no delta snapshot was taken, so this tested nothing");

    // Back again: the copy after the switch takes no account of the deltas.
    store.update_state_strategy("s", StateStrategy::List).unwrap();
    for n in 95..99 {
        write(&store, StateOperation::Append(item(n).into_bytes()));
        expected.push(item(n));
        check_readers(&store, &list(&expected), &format!("item {n}"));
    }
}

/// A list copy is a full copy wherever the store counts or looks for one.
#[test]
fn a_list_copy_counts_as_a_full_snapshot() {
    let dir = TempDir::new().unwrap();
    let store = create(dir.path(), StateStrategy::List);
    append(&store, 0..30);
    let copy = store.compact_state("s").unwrap().unwrap();
    let after = append(&store, 30..33);
    append(&store, 33..40);

    assert!(store.get_chain_stats("s").unwrap().unwrap().has_full_snapshot);
    let main = store.get_compaction_stats("s").unwrap();
    assert!(main.last_full_snapshot_offset.is_some());
    // A branch at an older moment finds the same copy, also from behind a newer one.
    for (name, at, changes, len) in [
        ("at the copy", copy.sequence, 0, 30),
        ("after it", after, 1, 33),
        ("at the copy, behind another", copy.sequence, 0, 30),
        ("after it, behind another", after, 1, 33),
    ] {
        if name == "at the copy, behind another" {
            store.compact_state("s").unwrap().unwrap();
            append(&store, 40..45);
        }
        store.create_branch_at(name, "main", at).unwrap();
        store.switch_branch(name).unwrap();
        let branch = store.get_compaction_stats("s").unwrap();
        assert_eq!(branch.last_full_snapshot_offset, main.last_full_snapshot_offset, "{name}");
        assert_eq!(branch.ops_since_last_full_snapshot, changes, "{name}");
        check_readers(&store, &list(&(0..len).map(item).collect::<Vec<_>>()), name);
        store.switch_branch("main").unwrap();
    }
}

#[test]
fn a_list_copy_ends_a_snapshot_failure() {
    let dir = TempDir::new().unwrap();
    let store = create(dir.path(), StateStrategy::List);
    write(&store, StateOperation::Append(b"not JSON".to_vec()));
    for n in 0..600 {
        write(&store, StateOperation::Append(item(n).into_bytes()));
    }
    assert_eq!(store.snapshot_failures().len(), 1);
    store.set_auto_snapshot(false);
    write(&store, StateOperation::Set(b"[1,2]".to_vec()));
    write(&store, StateOperation::Append(b"3".to_vec()));
    assert_eq!(store.snapshot_failures().len(), 1);
    let copy = store.compact_state("s").unwrap().unwrap();
    assert!(matches!(stored(&store, &copy).operation, StateOperation::List(_)));
    assert!(store.snapshot_failures().is_empty());
}

/// The changes after the last checkpoint are replayed at open.
#[test]
fn copies_and_sets_after_the_last_checkpoint_are_replayed() {
    let dir = TempDir::new().unwrap();
    let store = create(dir.path(), StateStrategy::List);
    append(&store, 0..1500);
    store.sync().unwrap();
    let saved = ["state.bin", "branches.bin"].map(|name| (name, std::fs::read(dir.path().join(name)).unwrap()));
    store.compact_state("s").unwrap();
    append(&store, 0..9);
    let mut items = split(&value(&store));
    items.remove(3);
    write(&store, StateOperation::Set(list(&items)));
    write(&store, StateOperation::Edit { index: 1, new_value: b"5".to_vec() });
    items[1] = "5".into();
    store.sync().unwrap();
    drop(store);
    for (name, bytes) in saved {
        std::fs::write(dir.path().join(name), bytes).unwrap();
    }
    let store = Store::open(config(dir.path())).unwrap();
    check_readers(&store, &list(&items), "replayed");
}

/// Damage to an item that a copy names is an error, never other bytes, and a
/// new value can still be set.
#[test]
fn damage_where_a_place_points_is_an_error() {
    let dir = TempDir::new().unwrap();
    let store = create(dir.path(), StateStrategy::List);
    append(&store, 0..100);
    store.compact_state("s").unwrap();
    // On the disk, as an open would refuse the damage in so short a log.
    store.sync().unwrap();
    store.clear_state_caches();
    let path = dir.path().join("records.log");
    let log = std::fs::read(&path).unwrap();
    let text = item(98);
    let at = log.windows(text.len()).position(|bytes| bytes == text.as_bytes()).unwrap() + 5;
    let mut file = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
    file.seek(SeekFrom::Start(at as u64)).unwrap();
    file.write_all(&[log[at] ^ 1]).unwrap();

    let refused = store.get_state("s").unwrap_err();
    assert!(matches!(refused, StoreError::DamagedItem { index: 98, .. }), "{refused}");
    assert_eq!(store.get_state_item("s", 97).unwrap().unwrap(), item(97).into_bytes());
    let mut items: Vec<String> = (0..100).map(item).collect();
    items.remove(98);
    assert_eq!(store.get_undamaged_items("s").unwrap().unwrap(), (list(&items), vec![98]));
    items.insert(98, item(98));
    write(&store, StateOperation::Set(list(&items)));
    check_readers(&store, &list(&items), "set again");
}

/// Damage to a table that a later copy names loses the items it names, and
/// no others.
#[test]
fn damage_to_a_table_loses_only_its_items() {
    let dir = TempDir::new().unwrap();
    let store = create(dir.path(), StateStrategy::List);
    append(&store, 0..5000);
    let copy = store.compact_state("s").unwrap().unwrap();
    append(&store, 5000..5003);
    store.compact_state("s").unwrap();
    store.sync().unwrap();
    let StateOperation::List(copy) = stored(&store, &copy).operation else { panic!("not a copy") };
    store.clear_state_caches();
    let path = dir.path().join("records.log");
    let log = std::fs::read(&path).unwrap();
    // In the third of its five tables.
    let at = log.windows(copy.tables.len()).position(|bytes| bytes == copy.tables).unwrap() + copy.tables.len() / 2;
    let mut file = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
    file.seek(SeekFrom::Start(at as u64)).unwrap();
    file.write_all(&[log[at] ^ 1]).unwrap();

    let refused = store.get_state("s").unwrap_err();
    assert!(matches!(refused, StoreError::DamagedItem { index: 2048, .. }), "{refused}");
    let (left, damaged) = store.get_undamaged_items("s").unwrap().unwrap();
    assert_eq!(damaged, (2048..3072).collect::<Vec<_>>());
    assert!(left == list(&(0..2048).chain(3072..5003).map(item).collect::<Vec<_>>()));
    let some = store.get_state_items_by_ordinal("s", &[4999, 0, 9999, 3072, 0]).unwrap();
    let expected = [Some(4999), Some(0), None, Some(3072), Some(0)].map(|n| n.map(|n| item(n).into_bytes()));
    assert_eq!(some, expected);
    // What is left can be written as the list, and is one again.
    write(&store, StateOperation::Set(left.clone()));
    assert!(value(&store) == left);
}

/// Releases that can't read a place must refuse the store, so its MANIFEST
/// names the feature before the first copy, and even before `state.bin` holds
/// the strategy.
#[test]
fn a_store_names_the_feature_before_it_needs_it() {
    let dir = TempDir::new().unwrap();
    let features = |path: &Path| {
        let manifest = std::fs::read(path.join("MANIFEST")).unwrap();
        (manifest[4], manifest.get(5..13).map(|bits| u64::from_le_bytes(bits.try_into().unwrap())))
    };
    drop(create(&dir.path().join("twin"), APPEND_LOG));
    assert_eq!(features(&dir.path().join("twin")), (1, None), "every release reads an append log's store");
    drop(create(&dir.path().join("list"), StateStrategy::List));
    assert_eq!(features(&dir.path().join("list")), (2, Some(8 | 16 | 32)));
}

#[test]
fn only_the_store_writes_a_list_and_readers_get_its_text() {
    let dir = TempDir::new().unwrap();
    let store = create(dir.path(), StateStrategy::List);
    append(&store, 0..40);
    let mut items: Vec<String> = (0..40).map(item).collect();
    items[7] = "7".into();
    let set = store.update_state("s", StateOperation::Set(list(&items))).unwrap();
    let operation = stored(&store, &set).operation;
    assert!(matches!(operation, StateOperation::List(_)));
    let refused = store.update_state("s", operation);
    assert!(matches!(refused, Err(StoreError::InvalidOperation(_))), "{refused:?}");
    let update = store.get_state_update(set.id).unwrap().unwrap();
    assert!(matches!(update.operation, StateOperation::Set(text) if text == list(&items)));
}
