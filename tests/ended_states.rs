//! `end_states`: ended states leave `state.bin` and read as they did.
//!
//! Most tests write the same things to a store that ends states and to one
//! that doesn't, and compare every answer.

use chronicle::{
    BranchId, FieldIndexKind, RecordId, Sequence, StateOperation, StateRegistration, StateSelection,
    StateStrategy, Store, StoreConfig, StoreError, TreeEntry,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use tempfile::TempDir;

fn config(path: &Path) -> StoreConfig {
    StoreConfig { path: path.to_owned(), ..Default::default() }
}

fn log_strategy() -> StateStrategy {
    StateStrategy::AppendLog { delta_snapshot_every: 3, full_snapshot_every: 2 }
}

fn strategy(id: &str) -> StateStrategy {
    match id.rsplit(['/', '-']).next().unwrap() {
        "log" => log_strategy(),
        "list" => StateStrategy::List,
        "note" => StateStrategy::Patch,
        "words" => StateStrategy::PatchFromLog,
        "files" => StateStrategy::Tree { delta_snapshot_every: 3, full_snapshot_every: 2 },
        _ => StateStrategy::Snapshot,
    }
}

fn register(store: &Store, id: &str) -> bool {
    match store.register_state(StateRegistration { id: id.into(), strategy: strategy(id), initial_value: None }) {
        Ok(()) => true,
        Err(StoreError::StateExists(_)) => false,
        Err(error) => panic!("registering {id}: {error}"),
    }
}

fn bytes(value: Value) -> Vec<u8> {
    serde_json::to_vec(&value).unwrap()
}

fn append(store: &Store, id: &str, value: Value) {
    store.update_state(id, StateOperation::Append(bytes(value))).unwrap();
}

fn read(store: &Store, id: &str) -> Option<Value> {
    store.get_state(id).unwrap().map(|bytes| serde_json::from_slice(&bytes).unwrap())
}

fn size(store: &Path, file: &str) -> u64 {
    fs::metadata(store.join(file)).map(|file| file.len()).unwrap_or(0)
}

/// What a crash leaves: the files as they are, without the store's close.
fn crash_copy(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        if entry.file_type().unwrap().is_file() {
            fs::copy(entry.path(), to.join(entry.file_name())).unwrap();
        }
    }
}

#[test]
fn ended_states_leave_the_checkpoint_and_read_as_before() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let mut store = Store::create(config(&path)).unwrap();
    register(&store, "kept/log");
    append(&store, "kept/log", json!("stays"));
    let mut moments = Vec::new();
    for job in 0..200 {
        for part in 0..12 {
            register(&store, &format!("job/{job}/{part}-log"));
        }
        let id = format!("job/{job}/0-log");
        append(&store, &id, json!({"job": job, "step": 1}));
        let earlier = store.current_branch().head;
        append(&store, &id, json!({"job": job, "step": 2}));
        store.register_state_field_index(&id, "/step", FieldIndexKind::Number).unwrap();
        moments.push((id, earlier));
        assert_eq!(store.end_states(&format!("job/{job}")).unwrap(), 12);
        assert_eq!(store.end_states(&format!("job/{job}")).unwrap(), 0, "ending again finds nothing to end");
        if job == 19 {
            store.sync().unwrap();
        }
        if job == 20 {
            let (state, fields) = (size(&path, "state.bin"), size(&path, "state-indexes.bin"));
            assert!(state < 1500, "state.bin holds {state} bytes after 20 jobs");
            assert!(fields < 200, "state-indexes.bin holds {fields} bytes after 20 jobs");
        }
    }
    for reopened in [false, true] {
        if reopened {
            drop(store);
            store = Store::open(config(&path)).unwrap();
        } else {
            store.sync().unwrap();
        }
        let (state, fields) = (size(&path, "state.bin"), size(&path, "state-indexes.bin"));
        println!("200 jobs of 12 states: state.bin {state} bytes, state-indexes.bin {fields}");
        assert!(state < 1500, "state.bin holds {state} bytes after 200 jobs");
        assert!(fields < 200, "state-indexes.bin holds {fields} bytes after 200 jobs");
        for (job, (id, earlier)) in moments.iter().enumerate() {
            let first = json!({"job": job, "step": 1});
            assert_eq!(read(&store, id), Some(json!([first, {"job": job, "step": 2}])));
            assert_eq!(store.get_state_len(id).unwrap(), Some(2));
            let then = store.get_state_at(id, *earlier).unwrap().unwrap();
            assert_eq!(serde_json::from_slice::<Value>(&then).unwrap(), json!([first]));
            assert_eq!(read(&store, &format!("job/{job}/1-log")), None, "never written");
        }
        assert_eq!(read(&store, "kept/log"), Some(json!(["stays"])));
    }
}

#[test]
fn a_write_goes_on_from_where_an_ended_state_was() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = Store::create(config(&path)).unwrap();
    register(&store, "job/log");
    for n in 0..10 {
        append(&store, "job/log", json!(n));
    }
    store.end_states("job").unwrap();
    assert!(!register(&store, "job/log"), "an ended state is still registered");
    let wider = StateStrategy::AppendLog { delta_snapshot_every: 50, full_snapshot_every: 10 };
    store.update_state_strategy("job/log", wider).unwrap();
    assert!(store.update_state_strategy("job/log", StateStrategy::Snapshot).is_err(), "the kind stays");
    store.update_state("job/log", StateOperation::Edit { index: 9, new_value: bytes(json!("nine")) }).unwrap();
    append(&store, "job/log", json!(10));
    let whole = json!([0, 1, 2, 3, 4, 5, 6, 7, 8, "nine", 10]);
    assert_eq!(read(&store, "job/log"), Some(whole.clone()));

    // The checkpoint was saved by the strategy's change, after the ending:
    // the writes since then are replayed onto a head only the log holds.
    let crashed = dir.path().join("crashed");
    crash_copy(&path, &crashed);
    let store = Store::open(config(&crashed)).unwrap();
    assert_eq!(read(&store, "job/log"), Some(whole.clone()));

    store.end_states("job").unwrap();
    append(&store, "job/log", json!(11));
    let crashed_again = dir.path().join("crashed-again");
    crash_copy(&crashed, &crashed_again);
    let store = Store::open(config(&crashed_again)).unwrap();
    assert_eq!(store.get_state_len("job/log").unwrap(), Some(12));
    assert_eq!(store.get_state_item("job/log", 9).unwrap(), Some(bytes(json!("nine"))));
    assert_eq!(store.get_state_item("job/log", 11).unwrap(), Some(b"11".to_vec()));
}

#[test]
fn a_crash_before_any_checkpoint_replays_the_ending() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = Store::create(config(&path)).unwrap();
    register(&store, "job/log");
    register(&store, "other/log");
    append(&store, "other/log", json!(0));
    store.end_states("other").unwrap(); // registers the store's list
    append(&store, "job/log", json!(1));
    store.end_states("job").unwrap();
    append(&store, "job/log", json!(2));
    store.end_states("job").unwrap();

    let crashed = dir.path().join("crashed");
    crash_copy(&path, &crashed);
    let store = Store::open(config(&crashed)).unwrap();
    assert_eq!(read(&store, "job/log"), Some(json!([1, 2])));
    store.sync().unwrap();
    assert!(size(&crashed, "state.bin") < 500, "replay drops the ended heads too");
}

/// A kill can leave any part of what the log got since the last save. The
/// heads are in `state.bin` then and, from some point on, in the ending too.
#[test]
fn a_kill_anywhere_in_an_ending_loses_nothing() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = Store::create(config(&path)).unwrap();
    for id in ["other/log", "job/log", "job/value"] {
        register(&store, id);
    }
    append(&store, "other/log", json!(0));
    store.end_states("other").unwrap(); // registers the store's list
    // Two appends in all: a third would add a snapshot after its own record.
    append(&store, "job/log", json!(0));
    store.update_state("job/value", StateOperation::Set(bytes(json!("kept")))).unwrap();
    store.sync().unwrap();
    let saved = dir.path().join("saved");
    crash_copy(&path, &saved);
    let start = size(&path, "records.log");
    assert_eq!(store.end_states("job").unwrap(), 2);
    let ended = size(&path, "records.log");
    append(&store, "job/log", json!(1));
    let log = fs::read(path.join("records.log")).unwrap();
    assert!(start < ended && ended < log.len() as u64);

    let cuts = (start..log.len() as u64).step_by(7).chain([ended, log.len() as u64]);
    for (n, cut) in cuts.enumerate() {
        let killed = dir.path().join(format!("killed-{n}"));
        crash_copy(&saved, &killed);
        fs::write(killed.join("records.log"), &log[..cut as usize]).unwrap();
        let mut items = if cut == log.len() as u64 { vec![0, 1] } else { vec![0] };
        let store = Store::open(config(&killed)).unwrap();
        assert_eq!(read(&store, "job/log"), Some(json!(items)), "the log cut at {cut} of {start}..{ended}");
        assert_eq!(read(&store, "job/value"), Some(json!("kept")), "the log cut at {cut}");
        append(&store, "job/log", json!(9));
        items.push(9);
        drop(store);
        let store = Store::open(config(&killed)).unwrap();
        assert_eq!(read(&store, "job/log"), Some(json!(items)), "written on after a cut at {cut}");
        assert_eq!(read(&store, "job/value"), Some(json!("kept")));
    }
}

/// A strategy belongs to the state, not to a branch: a branch that writes a
/// state first after it ended on another one still finds it.
#[test]
fn a_first_write_on_another_branch_finds_the_strategy() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = Store::create(config(&path)).unwrap();
    let main = store.current_branch().id;
    let other = store.create_branch("other", None).unwrap().id;
    let file = |n: u64| {
        let entry = TreeEntry { blob_hash: format!("{n:064x}"), size: n, mode: 0o644 };
        StateOperation::TreeSet { path: format!("file-{n}"), entry }
    };
    for id in ["job/log", "job/files"] {
        register(&store, id);
    }
    append(&store, "job/log", json!("main"));
    store.update_state("job/files", file(1)).unwrap();
    assert_eq!(store.end_states("job").unwrap(), 2);
    store.sync().unwrap();
    for n in 0..8 {
        store.update_state_on(other, "job/log", StateOperation::Append(bytes(json!(n)))).unwrap();
        store.update_state_on(other, "job/files", file(n)).unwrap();
    }
    let check = |store: &Store| {
        for id in ["job/log", "job/files"] {
            let chain = store.get_chain_stats_on(other, id).unwrap().unwrap();
            assert!(chain.has_full_snapshot, "{id} has its full copies: {chain:?}");
        }
        assert_eq!(store.get_state_len_on(main, "job/log").unwrap(), Some(1));
        assert_eq!(store.get_state_len_on(other, "job/log").unwrap(), Some(8));
    };
    check(&store);
    let crashed = dir.path().join("crashed");
    crash_copy(&path, &crashed);
    check(&Store::open(config(&crashed)).unwrap());
}

/// Ending a namespace leaves those inside it, whose owner may be at work.
#[test]
fn a_namespace_inside_an_ended_one_goes_on() {
    let dir = TempDir::new().unwrap();
    let store = Store::create(config(dir.path())).unwrap();
    for id in ["job/x/log", "job/x/y/log", "job/xy/log"] {
        register(&store, id);
        append(&store, id, json!(id));
    }
    assert_eq!(store.end_states("job/x").unwrap(), 1);
    assert_eq!(store.end_states("job").unwrap(), 0, "it has no states of its own");
    assert_eq!(store.end_states("job/x/y").unwrap(), 1, "it hadn't ended with job/x");
    assert_eq!(store.end_states("job/xy").unwrap(), 1);
    for id in ["job/x/log", "job/x/y/log", "job/xy/log"] {
        assert_eq!(read(&store, id), Some(json!([id])));
    }
}

#[test]
fn branches_keep_what_had_ended() {
    let dir = TempDir::new().unwrap();
    let store = Store::create(config(dir.path())).unwrap();
    store.create_branch("source", None).unwrap();
    let source = store.switch_branch("source").unwrap().name;
    for id in ["a/log", "a/value", "b/log", "b/value"] {
        register(&store, id);
    }
    append(&store, "a/log", json!("before"));
    store.update_state("b/value", StateOperation::Set(bytes(json!("b")))).unwrap();
    let before = store.current_branch().head;
    append(&store, "a/log", json!("last"));
    let last = store.current_branch().head;
    store.end_states("a").unwrap();
    store.end_states("b").unwrap();
    let ended = store.current_branch().head;

    let on = |branch: BranchId, id: &str| -> Option<Value> {
        store.get_state_on(branch, id).unwrap().map(|bytes| serde_json::from_slice(&bytes).unwrap())
    };
    let at_before = store.create_branch_at("at-before", &source, before).unwrap().id;
    let at_last = store.create_branch_at("at-last", &source, last).unwrap().id;
    let at_end = store.create_branch_at("at-end", &source, ended).unwrap().id;
    let child = store.create_branch("child", Some(&source)).unwrap().id;
    let both = json!(["before", "last"]);
    assert_eq!(on(at_before, "a/log"), Some(json!(["before"])));
    for branch in [at_last, at_end, child] {
        assert_eq!(on(branch, "a/log"), Some(both.clone()));
        assert_eq!(on(branch, "b/value"), Some(json!("b")));
    }

    let only_a = StateSelection { state_ids: vec![], state_prefixes: vec!["a/".into()] };
    let only_value = StateSelection { state_ids: vec!["b/value".into()], state_prefixes: vec![] };
    let a = store.create_branch_with_states("only-a", Some(&source), &only_a).unwrap().id;
    let a_before = store.create_branch_at_with_states("only-a-before", &source, before, &only_a).unwrap().id;
    let value = store.create_branch_with_states("only-value", Some(&source), &only_value).unwrap().id;
    assert_eq!((on(a, "a/log"), on(a, "b/value")), (Some(both.clone()), None));
    assert_eq!((on(a_before, "a/log"), on(a_before, "b/value")), (Some(json!(["before"])), None));
    assert_eq!((on(value, "a/log"), on(value, "b/value")), (None, Some(json!("b"))));

    // A write on one branch wakes the state there and nowhere else.
    store.update_state_on(child, "a/log", StateOperation::Append(bytes(json!("child")))).unwrap();
    assert_eq!(on(child, "a/log"), Some(json!(["before", "last", "child"])));
    assert_eq!(read(&store, "a/log"), Some(both.clone()));

    // A branch outlives the one it came from.
    store.switch_branch("only-a").unwrap();
    store.delete_branch(&source).unwrap();
    store.sync().unwrap();
    append(&store, "a/log", json!("on"));
    assert_eq!(on(a, "a/log"), Some(json!(["before", "last", "on"])));
    assert_eq!(on(at_end, "a/log"), Some(both));
}

#[test]
fn the_store_keeps_its_list_to_itself_and_says_what_it_needs() {
    let dir = TempDir::new().unwrap();
    let store = Store::create(config(dir.path())).unwrap();
    register(&store, "a/log");
    append(&store, "a/log", json!(1));
    let version = |path: &Path| fs::read(path.join("MANIFEST")).unwrap()[4];
    assert_eq!(version(dir.path()), 1, "nothing changes for a store that ends no state");
    for wrong in ["", "a/"] {
        assert!(matches!(store.end_states(wrong), Err(StoreError::InvalidOperation(_))), "'{wrong}' is no namespace");
    }
    assert_eq!(store.end_states("nothing").unwrap(), 0);
    assert_eq!(version(dir.path()), 1);
    store.end_states("a").unwrap();
    let manifest = fs::read(dir.path().join("MANIFEST")).unwrap();
    assert_eq!(manifest[4], 2, "releases that know only version 1 refuse the store");
    let features = u64::from_le_bytes(manifest[5..13].try_into().unwrap());
    assert_eq!(features, 1 << 2 | 1 << 4 | 1 << 5, "and that it may hold a journal and sealed records");

    let list = "chronicle/ended-states";
    let item = StateOperation::Append(b"1".to_vec());
    assert!(store.update_state(list, item).is_err());
    assert!(store.append_to_state_json_with_identity(list, json!({}), "id", "sequence").is_err());
    assert!(store.append_many_to_state(list, vec![b"1".to_vec()]).is_err());
    assert_eq!(store.end_states("chronicle").unwrap(), 0, "the list itself doesn't end");
    assert_eq!(read(&store, "a/log"), Some(json!([1])));
    let item = read(&store, list).unwrap()[0].clone();
    assert_eq!(item["namespace"], "a", "and anyone can read it");
    let ending = store.get_record(RecordId(item["record"].as_u64().unwrap())).unwrap().unwrap();
    assert_eq!(ending.record_type, "states_ended");
}

/// The store holds its list of endings decoded and adds each new one to it, on
/// each branch, past the snapshots that the list itself gets. An open reads the
/// list from the log, so both have to lead to the same states. Each branch
/// writes values of its own: an ending on one must not show on the other.
#[test]
fn a_long_list_of_endings_leads_where_a_new_open_finds_it() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = Store::create(config(&path)).unwrap();
    let main = store.current_branch().id;
    let mut branches = vec![main];
    let mut lists: BTreeMap<(BranchId, String), Vec<usize>> = BTreeMap::new();
    // Each job ends three times, the first time before anything is written.
    for n in 0..330 {
        if n == 150 {
            let fork = store.create_branch("fork", None).unwrap().id;
            let inherited: Vec<_> = lists.iter().map(|((_, id), list)| ((fork, id.clone()), list.clone())).collect();
            lists.extend(inherited);
            branches.push(fork);
        }
        let job = format!("job/{}", n % 110);
        let log = format!("{job}/log");
        register(&store, &log);
        register(&store, &format!("{job}/never-written"));
        for (side, &branch) in branches.iter().enumerate() {
            if n >= 110 {
                let value = n + 1000 * side;
                store.update_state_on(branch, &log, StateOperation::Append(bytes(json!(value)))).unwrap();
                lists.entry((branch, log.clone())).or_default().push(value);
            }
            assert!(store.end_states_on(branch, &job).unwrap() > 0, "{job} at {n}");
        }
    }
    let check = |store: &Store| {
        for ((branch, id), list) in &lists {
            let read = store.get_state_on(*branch, id).unwrap().map(|bytes| serde_json::from_slice::<Value>(&bytes).unwrap());
            assert_eq!(read, Some(json!(list)), "{id} on {branch:?}");
        }
    };
    check(&store);
    let crashed = dir.path().join("crashed");
    crash_copy(&path, &crashed);
    check(&Store::open(config(&crashed)).unwrap());
}

/// Everything that looks at a state without writing to it first finds an ended
/// one of each kind that names bytes elsewhere in the log.
#[test]
fn an_ended_list_and_an_ended_note_are_found_by_every_way_in() {
    let dir = TempDir::new().unwrap();
    let store = Store::create(config(dir.path())).unwrap();
    let words = "the same words every time ".repeat(40);
    register(&store, "job/list");
    register(&store, "job/note");
    for n in 0..600 {
        append(&store, "job/list", json!({ "n": n }));
        store.update_state("job/note", StateOperation::Set(bytes(json!({ "n": n % 7, "stays": words })))).unwrap();
    }
    let end = || assert_eq!(store.end_states("job").unwrap(), 2);
    let shown = |bytes: Option<Vec<u8>>| serde_json::from_slice::<Value>(&bytes.unwrap()).unwrap();
    end();
    assert_eq!(shown(store.get_state_tail("job/list", 2).unwrap()), json!([{ "n": 598 }, { "n": 599 }]));
    assert_eq!(store.get_state_len("job/list").unwrap(), Some(600));
    assert_eq!(read(&store, "job/note"), Some(json!({ "n": 599 % 7, "stays": words })));

    // A field registered after the end is searched in the ended state.
    store.register_state_field_index("job/list", "/n", FieldIndexKind::Number).unwrap();
    let found = store.query_state_index_range("job/list", "/n", Some(597.0), None, None, None, false).unwrap();
    assert_eq!(found, Some(vec![597, 598, 599]));

    // An edit is checked against the ended list's length, and goes on from it.
    let edit = |index| StateOperation::Edit { index, new_value: bytes(json!("edited")) };
    assert!(store.update_state("job/list", edit(600)).is_err());
    store.update_state("job/list", edit(599)).unwrap();
    assert_eq!(shown(store.get_state_tail("job/list", 2).unwrap()), json!([{ "n": 598 }, "edited"]));

    // So does the next value of the note, and a full copy of either.
    store.update_state("job/note", StateOperation::Set(bytes(json!({ "n": 8, "stays": words })))).unwrap();
    end();
    for id in ["job/list", "job/note"] {
        let before = read(&store, id);
        assert!(store.compact_state(id).unwrap().is_some(), "{id} is there to compact");
        assert_eq!(read(&store, id), before);
    }
    assert_eq!(read(&store, "job/note").unwrap()["n"], 8);
    assert_eq!(read(&store, "job/list").unwrap()[599], "edited");
}

/// Readers and a writer never find a state missing while another thread ends
/// it over and over.
#[test]
fn a_state_is_never_missing_while_it_ends() {
    let dir = TempDir::new().unwrap();
    let store = Store::create(config(dir.path())).unwrap();
    register(&store, "job/log");
    append(&store, "job/log", json!(0));
    let done = std::sync::atomic::AtomicBool::new(false);
    std::thread::scope(|threads| {
        for _ in 0..2 {
            threads.spawn(|| {
                let mut seen = 1;
                while !done.load(std::sync::atomic::Ordering::Relaxed) {
                    let len = store.get_state_len("job/log").unwrap().expect("the state is there");
                    assert!(len >= seen, "{len} items after {seen}");
                    seen = len;
                    assert!(read(&store, "job/log").unwrap().as_array().unwrap().len() >= seen);
                }
            });
        }
        threads.spawn(|| {
            while !done.load(std::sync::atomic::Ordering::Relaxed) {
                store.end_states("job").unwrap();
            }
        });
        for n in 1..400 {
            append(&store, "job/log", json!(n));
        }
        done.store(true, std::sync::atomic::Ordering::Relaxed);
    });
    let all: Vec<u64> = (0..400).collect();
    assert_eq!(read(&store, "job/log"), Some(json!(all)));
}

struct Random(u64);

impl Random {
    fn below(&mut self, n: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % n as u64) as usize
    }
}

/// One store that ends states and one that doesn't, written alike.
struct Twins {
    dir: TempDir,
    opened: usize,
    paths: [PathBuf; 2],
    stores: [Store; 2],
    branches: BTreeMap<String, Twin>,
}

#[derive(Clone)]
struct Twin {
    ids: [BranchId; 2],
    /// The two stores' sequences at each step on the branch. They differ, as
    /// an ending takes sequences of its own.
    moments: Vec<[Sequence; 2]>,
}

const PARTS: [&str; 6] = ["log", "list", "value", "note", "words", "files"];
/// Two of them inside another.
const JOBS: [&str; 5] = ["job/a", "job/a/b", "job/a/b/c", "job/d", "job/e"];

impl Twins {
    fn new() -> Self {
        let dir = TempDir::new().unwrap();
        let paths = [dir.path().join("ends"), dir.path().join("plain")];
        let stores = [Store::create(config(&paths[0])).unwrap(), Store::create(config(&paths[1])).unwrap()];
        let main = [stores[0].current_branch(), stores[1].current_branch()];
        let twin = Twin { ids: [main[0].id, main[1].id], moments: vec![[main[0].head, main[1].head]] };
        Twins { dir, opened: 0, paths, stores, branches: BTreeMap::from([(main[0].name.clone(), twin)]) }
    }

    fn note(&mut self, branch: &str) {
        let twin = self.branches.get_mut(branch).unwrap();
        let head = |n: usize| self.stores[n].get_branch_by_id(twin.ids[n]).unwrap().head;
        twin.moments.push([head(0), head(1)]);
    }

    fn write(&mut self, random: &mut Random, branch: &str, id: &str, n: usize) {
        let new = [register(&self.stores[0], id), register(&self.stores[1], id)];
        assert_eq!(new[0], new[1], "whether {id} was registered");
        let ids = self.branches[branch].ids;
        let len = self.stores[1].get_state_len_on(ids[1], id).unwrap().unwrap_or(0);
        let operation = match id.rsplit('/').next().unwrap() {
            "value" => StateOperation::Set(bytes(json!({ "n": n }))),
            "note" | "words" => StateOperation::Set(bytes(json!({ "n": n, "stays": "the same words every time ".repeat(40) }))),
            "list" if len > 0 && random.below(5) == 0 => {
                let list = self.stores[1].get_state_on(ids[1], id).unwrap().unwrap();
                let mut list: Vec<Value> = serde_json::from_slice(&list).unwrap();
                list[random.below(len)] = json!({ "set": n });
                StateOperation::Set(bytes(json!(list)))
            }
            "files" => {
                let entry = TreeEntry { blob_hash: format!("{n:064x}"), size: n as u64, mode: 0o644 };
                StateOperation::TreeSet { path: format!("file-{}", random.below(6)), entry }
            }
            _ => match random.below(8) {
                0 if len > 0 => StateOperation::Edit { index: random.below(len), new_value: bytes(json!({ "edit": n })) },
                1 if len > 3 => StateOperation::Redact { start: 1, end: 2 + random.below(2) },
                2 => StateOperation::AppendMany(vec![bytes(json!(n)), bytes(json!("and one more"))]),
                _ => StateOperation::Append(bytes(json!({ "n": n }))),
            },
        };
        for (store, branch) in self.stores.iter().zip(ids) {
            store.update_state_on(branch, id, operation.clone()).unwrap();
        }
        self.note(branch);
    }

    fn fork(&mut self, random: &mut Random, from: &str, name: String) {
        let parent = self.branches[from].clone();
        let job = format!("{}/", JOBS[random.below(JOBS.len())]);
        let selection = StateSelection {
            state_ids: vec![format!("{}/log", JOBS[random.below(JOBS.len())])],
            state_prefixes: vec![job],
        };
        let kind = random.below(4);
        let cut = if kind < 2 { parent.moments.len() - 1 } else { random.below(parent.moments.len()) };
        let [a, b] = [0, 1].map(|n| {
            let store = &self.stores[n];
            let at = parent.moments[cut][n];
            let made = match kind {
                0 => store.create_branch(&name, Some(from)),
                1 => store.create_branch_with_states(&name, Some(from), &selection),
                2 => store.create_branch_at(&name, from, at),
                _ => store.create_branch_at_with_states(&name, from, at, &selection),
            };
            made.unwrap()
        });
        let twin = Twin { ids: [a.id, b.id], moments: parent.moments[..=cut].to_vec() };
        self.branches.insert(name, twin);
    }

    fn reopen(&mut self, crash: bool) {
        self.opened += 1;
        for n in 0..2 {
            let next = self.dir.path().join(format!("{}-{n}", self.opened));
            if crash {
                crash_copy(&self.paths[n], &next);
                self.stores[n] = Store::open(config(&next)).unwrap();
                self.paths[n] = next;
            } else {
                let aside = Store::create(config(&next)).unwrap();
                drop(std::mem::replace(&mut self.stores[n], aside));
                self.stores[n] = Store::open(config(&self.paths[n])).unwrap();
            }
        }
    }

    fn compare(&self, branch: &str, id: &str, moment: usize) {
        let twin = &self.branches[branch];
        let [ends, plain] = [0, 1].map(|n| {
            let (store, branch) = (&self.stores[n], twin.ids[n]);
            let len = store.get_state_len_on(branch, id).unwrap();
            let last = len.unwrap_or(0).saturating_sub(1);
            let is_list = id.ends_with("log") || id.ends_with("list");
            let item = if is_list { store.get_state_item_on(branch, id, last).unwrap() } else { None };
            let tail = if is_list { store.get_state_tail_on(branch, id, 2).unwrap() } else { None };
            let now = store.get_state_on(branch, id).unwrap();
            let then = store.get_state_at_on(branch, id, twin.moments[moment][n]).unwrap();
            // A tree's length is an estimate until its next full snapshot.
            [len.filter(|_| !id.ends_with("files")).map(|len| len.to_string().into_bytes()), item, tail, now, then]
        });
        let text = |answers: &[Option<Vec<u8>>]| -> Vec<Option<String>> {
            answers.iter().map(|bytes| bytes.as_ref().map(|b| String::from_utf8_lossy(b).into_owned())).collect()
        };
        assert_eq!(text(&ends), text(&plain), "{id} on {branch} at step {moment}: length, last item, tail, now, then");
    }
}

#[test]
fn a_store_that_ends_states_answers_like_one_that_does_not() {
    for seed in 1..=12u64 {
        let mut random = Random(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        let mut twins = Twins::new();
        let mut endings = 0;
        for step in 0..500 {
            let names: Vec<String> = twins.branches.keys().cloned().collect();
            let branch = names[random.below(names.len())].clone();
            let id = format!("{}/{}", JOBS[random.below(JOBS.len())], PARTS[random.below(PARTS.len())]);
            match random.below(100) {
                0..=74 => twins.write(&mut random, &branch, &id, step),
                75..=89 => {
                    let job = JOBS[random.below(JOBS.len())];
                    endings += twins.stores[0].end_states_on(twins.branches[&branch].ids[0], job).unwrap();
                    twins.note(&branch);
                }
                90..=94 if names.len() < 8 => twins.fork(&mut random, &branch, format!("branch-{step}")),
                95..=96 => twins.reopen(true),
                97 => twins.reopen(false),
                98 => twins.stores.iter().for_each(|store| store.sync().unwrap()),
                _ => {}
            }
            let branch = &names[random.below(names.len())];
            let id = format!("{}/{}", JOBS[random.below(JOBS.len())], PARTS[random.below(PARTS.len())]);
            let moment = random.below(twins.branches[branch].moments.len());
            twins.compare(branch, &id, moment);
        }
        assert!(endings > 25, "seed {seed} ended only {endings} states");
        for (branch, twin) in &twins.branches {
            for job in JOBS {
                for part in PARTS {
                    for moment in 0..twin.moments.len() {
                        twins.compare(branch, &format!("{job}/{part}"), moment);
                    }
                }
            }
        }
    }
}
