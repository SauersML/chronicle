//! A store copied to patches and back keeps every record and every earlier
//! moment, and the store it was copied from isn't touched.

use chronicle::convert::{convert, copy_records, Form, Limits};
use chronicle::{
    BranchId, RecordInput, Sequence, StateManager, StateOperation, StateRegistration, StateStrategy, Store, StoreConfig,
    StoreError, TreeEntry,
};
use std::fs;
use std::path::{Path, PathBuf};
use tempfile::TempDir;

const PATCHES: Form = Form::Patches(Limits { times: 4, patches: 100 });

fn open(path: &Path) -> chronicle::Result<Store> {
    Store::open_or_create(StoreConfig { path: path.into(), blob_cache_size: 10, create_if_missing: true })
}

fn rows(count: usize, salt: usize) -> Vec<String> {
    (0..count).map(|i| format!(r#"{{"id":"row-{i}","text":"{:032x}"}}"#, (i + salt) * 7919)).collect()
}

fn json(rows: &[String]) -> Vec<u8> {
    format!("[{}]", rows.join(",")).into_bytes()
}

const LIST: StateStrategy = StateStrategy::AppendLog { delta_snapshot_every: 5, full_snapshot_every: 4 };
const TREE: StateStrategy = StateStrategy::Tree { delta_snapshot_every: 5, full_snapshot_every: 4 };
const STATES: [(&str, StateStrategy); 6] = [
    ("table", StateStrategy::Snapshot),
    ("patched", StateStrategy::Patch),
    ("object", StateStrategy::Patch),
    ("small", StateStrategy::Snapshot),
    ("list", LIST),
    ("tree", TREE),
];

/// Every kind of update, on branches that share their start.
fn fill(store: &Store) {
    for (id, strategy) in STATES {
        store.register_state(StateRegistration { id: id.into(), strategy, initial_value: None }).unwrap();
    }
    let mut table = rows(150, 0);
    store.update_state("list", StateOperation::Set(json(&rows(40, 0)))).unwrap();
    let mut branch = store.current_branch().id;
    for n in 0..120 {
        let set = |id: &str, value: Vec<u8>| store.update_state_on(branch, id, StateOperation::Set(value)).unwrap();
        store.append(RecordInput::raw("message", format!("message {n}").into_bytes())).unwrap();
        let at = n * 7919 % table.len();
        // serde_json writes this number as 1.4, and a value keeps its bytes.
        table[at] = format!(r#"{{"id":"changed-{n}","score":1.40}}"#);
        set("table", json(&table));
        set("patched", json(&table));
        set("object", format!(r#"{{"n":{n},"table":[{}]}}"#, table[..99].join(", ")).into_bytes());
        set("small", n.to_string().into_bytes());
        let entry = TreeEntry { blob_hash: format!("{n:064x}"), size: n as u64, mode: 0o644 };
        store.update_state_on(branch, "tree", StateOperation::TreeSet { path: format!("f{}", n % 30), entry }).unwrap();
        let operation = match n % 60 {
            10 => StateOperation::Append(br#"{"score": 1.4000000000000001}"#.to_vec()),
            20 => StateOperation::Edit { index: n % 30, new_value: format!(r#"{{"edited":{n}}}"#).into_bytes() },
            // Whole, for one new row.
            30 => StateOperation::Set(json(&rows(45, n / 60))),
            35 => StateOperation::Set(json(&rows(46, n / 60))),
            40 => StateOperation::Redact { start: 3, end: 4 },
            50 => StateOperation::AppendMany(rows(3, n).into_iter().map(String::into_bytes).collect()),
            _ => StateOperation::Append(format!(r#"{{"appended":{n}}}"#).into_bytes()),
        };
        store.update_state_on(branch, "list", operation).unwrap();
        if n % 35 == 34 {
            store.compact_state_on(branch, "patched").unwrap();
        }
        let main = store.current_branch();
        if n == 40 {
            branch = store.create_branch("fork", None).unwrap().id;
        }
        if n == 80 {
            branch = store.create_branch_at("earlier", &main.name, Sequence(main.head.0 / 2)).unwrap().id;
        }
    }
    store.store_blob(b"a blob", "text/plain").unwrap();
    store.sync().unwrap();
}

type Moment<'a> = (BranchId, &'a str, u64, Option<Vec<u8>>, Option<usize>);

fn every_moment(path: &Path) -> Vec<Moment<'static>> {
    moments_of(path, &STATES.map(|(id, _)| id))
}

/// Each state of every branch at every sequence, and how many items it has.
fn moments_of<'a>(path: &Path, ids: &[&'a str]) -> Vec<Moment<'a>> {
    let store = open(path).unwrap();
    let mut branches = store.list_branches();
    branches.sort_by_key(|branch| branch.id.0);
    let mut moments = Vec::new();
    for branch in branches {
        for &id in ids {
            let len = store.get_state_len_on(branch.id, id).unwrap();
            for at in 0..=branch.head.0 {
                moments.push((branch.id, id, at, store.get_state_at_on(branch.id, id, Sequence(at)).unwrap(), len));
            }
        }
    }
    moments
}

fn bytes(path: &Path) -> Vec<(PathBuf, Vec<u8>)> {
    let mut files: Vec<_> = fs::read_dir(path)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.is_file())
        .map(|path| (path.clone(), fs::read(path).unwrap()))
        .collect();
    files.sort();
    files
}

#[test]
fn a_store_goes_to_patches_and_back_with_every_moment_and_byte() {
    let dir = TempDir::new().unwrap();
    let [first, whole, patches, back] = ["first", "whole", "patches", "back"].map(|name| dir.path().join(name));
    fill(&open(&first).unwrap());
    // As a release before patches wrote it.
    convert(&first, &whole, Form::Whole).unwrap();
    assert_eq!(fs::read(whole.join("MANIFEST")).unwrap()[4..6], [2, 1], "only the feature for AppendMany");
    let moments = every_moment(&whole);
    assert!(moments == every_moment(&first));

    let before = bytes(&whole);
    let done = convert(&whole, &patches, PATCHES).unwrap();
    assert!(before == bytes(&whole), "the store is only read");
    assert!(done.changed > 300 && done.log_after * 5 < done.log_before, "{done:?}");
    // The appends that the list's whole copies spell without the space.
    assert!(done.respelled >= 2 && done.respelled_bytes >= 2 * 13, "{done:?}");
    assert!(moments == every_moment(&patches));
    assert!(open(&patches).unwrap().recovery().is_none());

    convert(&patches, &back, Form::Whole).unwrap();
    assert!(fs::read(back.join("records.log")).unwrap() == fs::read(whole.join("records.log")).unwrap());
    assert!(moments == every_moment(&back));

    // One that nothing opened goes back too.
    let [again, once_more] = ["again", "once more"].map(|name| dir.path().join(name));
    convert(&whole, &again, PATCHES).unwrap();
    convert(&again, &once_more, Form::Whole).unwrap();
    assert!(fs::read(once_more.join("records.log")).unwrap() == fs::read(whole.join("records.log")).unwrap());

    // The copy goes on like the store.
    for path in [&whole, &patches] {
        let store = open(path).unwrap();
        store.update_state_strategy("table", StateStrategy::Patch).unwrap();
        store.update_state("table", StateOperation::Set(json(&rows(601, 0)))).unwrap();
        store.update_state("list", StateOperation::Append(b"1".to_vec())).unwrap();
        assert!(store.store_blob(b"a blob", "text/plain").is_ok());
        drop(store);
    }
    assert!(every_moment(&whole) == every_moment(&patches));
}

/// The copy of a delta snapshot names items that go on in the middle of a
/// block, and later in the next one.
#[test]
fn a_delta_snapshot_goes_on_within_a_block() {
    let dir = TempDir::new().unwrap();
    let [first, whole, copy, back] = ["first", "whole", "copy", "back"].map(|name| dir.path().join(name));
    let items = rows(1_040, 0);
    let bytes = |items: &[String]| items.iter().map(|item| item.clone().into_bytes()).collect::<Vec<_>>();
    let store = open(&first).unwrap();
    store.register_state(StateRegistration { id: "list".into(), strategy: LIST, initial_value: None }).unwrap();
    store.update_state("list", StateOperation::AppendMany(bytes(&items[..1_017]))).unwrap();
    assert!(store.compact_state("list").unwrap().is_some());
    for item in bytes(&items[1_017..]) {
        store.update_state("list", StateOperation::Append(item)).unwrap();
    }
    assert_eq!(store.get_compaction_stats("list").unwrap().delta_snapshots_since_full, 4);
    drop(store);

    convert(&first, &whole, Form::Whole).unwrap();
    let done = convert(&whole, &copy, PATCHES).unwrap();
    assert_eq!(done.changed, 5, "the full snapshot and the four behind it: {done:?}");
    let store = open(&copy).unwrap();
    assert!(store.get_state_tail("list", 30).unwrap().unwrap() == json(&items[1_010..]));
    for n in [0, 1_016, 1_017, 1_023, 1_024, 1_039] {
        store.clear_state_caches();
        assert_eq!(store.get_state_item("list", n).unwrap().unwrap(), items[n].as_bytes(), "item {n}");
    }
    drop(store);
    assert!(moments_of(&whole, &["list"]) == moments_of(&copy, &["list"]));
    convert(&copy, &back, Form::Whole).unwrap();
    assert!(fs::read(back.join("records.log")).unwrap() == fs::read(whole.join("records.log")).unwrap());
}

#[test]
fn ended_states_get_smaller_too_and_an_old_release_finds_them_again() {
    const JOB: [(&str, StateStrategy); 5] = [
        ("table", StateStrategy::Snapshot),
        ("patched", StateStrategy::Patch),
        ("list", StateStrategy::List),
        ("log", LIST),
        ("idle", StateStrategy::Snapshot),
    ];
    let dir = TempDir::new().unwrap();
    let [first, copy, whole, back] = ["first", "copy", "whole", "back"].map(|name| dir.path().join(name));
    let write = |store: &Store, branch: BranchId, id: &str, n: usize| {
        let operation = if id.ends_with("list") || id.ends_with("log") {
            StateOperation::Append(format!(r#"{{"n":{n}}}"#).into_bytes())
        } else {
            let mut table = rows(100, 0);
            table[n] = format!(r#"{{"n":{n}}}"#);
            StateOperation::Set(json(&table))
        };
        store.update_state_on(branch, id, operation).unwrap();
    };

    let store = open(&first).unwrap();
    let main = store.current_branch().id;
    let ids: Vec<String> = (0..5).flat_map(|job| JOB.map(|(name, _)| format!("job/{job}/{name}"))).collect();
    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
    let mut branches = vec![main];
    for (job, own) in ids.chunks(JOB.len()).enumerate() {
        for (id, (_, strategy)) in own.iter().zip(JOB) {
            store.register_state(StateRegistration { id: id.to_string(), strategy, initial_value: None }).unwrap();
        }
        for n in 0..8 {
            for &id in &own[..4] {
                write(&store, main, id, n);
            }
        }
        // One branch before the job ends, where its states go on, and one after.
        if job == 2 {
            branches.push(store.create_branch("before", None).unwrap().id);
        }
        assert_eq!(store.end_states(&format!("job/{job}")).unwrap(), 5);
        if job == 3 {
            branches.push(store.create_branch("after", None).unwrap().id);
        }
    }
    let [_, before, after] = branches[..] else { unreachable!() };
    write(&store, before, "job/2/log", 10);
    write(&store, main, "job/1/table", 11);
    write(&store, after, "job/0/table", 12);
    assert_eq!(store.end_states_on(after, "job/0").unwrap(), 1);
    drop(store);
    let moments = moments_of(&first, &ids);

    let done = convert(&first, &copy, PATCHES).unwrap();
    assert!(done.changed > 30, "the tables of ended jobs are patches too: {done:?}");
    assert!(moments == moments_of(&copy, &ids));
    let index = |path: &Path| StateManager::load(path.join("state.bin")).unwrap();
    assert!(index(&copy).get_head(main, "job/0/table").is_none(), "an ended state stays out of state.bin");
    assert_eq!(fs::read(copy.join("MANIFEST")).unwrap()[4..6], [2, 0b111110]);

    convert(&first, &whole, Form::Whole).unwrap();
    convert(&copy, &back, Form::Whole).unwrap();
    assert!(fs::read(whole.join("records.log")).unwrap() == fs::read(back.join("records.log")).unwrap());
    for path in [&whole, &back] {
        assert!(moments == moments_of(path, &ids));
        assert_eq!(fs::read(path.join("MANIFEST")).unwrap()[4], 1, "no feature");
        // A release that knows no endings looks nowhere else.
        let index = index(path);
        for (branch, id, _, value, _) in &moments {
            assert!(value.is_none() || index.get_head(*branch, id).is_some(), "{id} on {branch:?}");
        }
        for (name, strategy) in JOB {
            let known = match strategy {
                StateStrategy::Patch => StateStrategy::Snapshot,
                StateStrategy::List => StateStrategy::AppendLog { delta_snapshot_every: 50, full_snapshot_every: 10 },
                strategy => strategy,
            };
            assert_eq!(index.get_strategy(&format!("job/4/{name}")), Some(known));
        }
    }

    // All of them go on alike, and the old form can be converted again.
    for path in [&first, &copy, &back] {
        let state = fs::read(path.join("state.bin")).unwrap();
        let store = open(path).unwrap();
        write(&store, main, "job/0/table", 20);
        write(&store, main, "job/4/log", 21);
        assert!(store.end_states("job/1").unwrap() > 0);
        drop(store);
        let journaled = state == fs::read(path.join("state.bin")).unwrap();
        assert_eq!(journaled, path != &back, "only the journal says that job/1 ended again");
    }
    let moments = moments_of(&first, &ids);
    for path in [&copy, &back] {
        assert!(moments == moments_of(path, &ids));
    }
    for (from, to, form) in [(&back, "a", PATCHES), (&first, "b", PATCHES), (&copy, "c", Form::Whole)] {
        let to = dir.path().join(to);
        convert(from, &to, form).unwrap();
        assert!(moments == moments_of(&to, &ids));
    }
}

#[test]
fn a_store_that_lacks_a_file_is_refused() {
    let dir = TempDir::new().unwrap();
    let [from, copy, aside] = ["from", "copy", "aside"].map(|name| dir.path().join(name));
    fill(&open(&from).unwrap());
    for file in ["MANIFEST", "records.log", "state.bin", "branches.bin"] {
        fs::rename(from.join(file), &aside).unwrap();
        let error = convert(&from, &copy, PATCHES).unwrap_err().to_string();
        assert!(error.contains(file), "{error}");
        assert!(!copy.exists());
        fs::rename(&aside, from.join(file)).unwrap();
    }
    convert(&from, &copy, PATCHES).unwrap();
    assert!(every_moment(&from) == every_moment(&copy));
}

#[test]
fn a_store_with_a_journal_is_copied_with_all_of_it_or_not_at_all() {
    const FILES: [&str; 2] = ["state.bin", "state.journal"];
    let dir = TempDir::new().unwrap();
    let [from, copy, again, back] = ["from", "copy", "again", "back"].map(|name| dir.path().join(name));
    fill(&open(&from).unwrap());
    let value = json(&rows(3, 0));
    let add = |id: &str| {
        let store = open(&from).unwrap();
        store
            .register_state(StateRegistration { id: id.into(), strategy: StateStrategy::Patch, initial_value: None })
            .unwrap();
        store.update_state(id, StateOperation::Set(value.clone())).unwrap();
        drop(store);
        FILES.map(|file| fs::read(from.join(file)).unwrap())
    };
    let older = add("late");
    let newer = add("later");
    assert!(older[0] == newer[0] && older[1].len() < newer[1].len(), "the premise: the journal grew");
    let put = |files: &[Vec<u8>; 2]| {
        for (file, bytes) in FILES.iter().zip(files) {
            fs::write(from.join(file), bytes).unwrap();
        }
    };

    put(&older);
    let refused = convert(&from, &copy, PATCHES);
    assert!(matches!(refused, Err(StoreError::MixedFiles(_))), "{refused:?}");
    assert!(!copy.exists());

    // A save that never finished.
    let [state, mut journal] = newer;
    journal.extend_from_slice(b"LNE\0 and no more");
    put(&[state, journal]);
    let before = bytes(&from);
    convert(&from, &copy, PATCHES).unwrap();
    assert!(before == bytes(&from), "the store is only read");
    assert!(!copy.join("state.journal").exists());
    let moments = every_moment(&copy);
    convert(&copy, &again, PATCHES).unwrap();
    convert(&copy, &back, Form::Whole).unwrap();
    assert_eq!(fs::read(back.join("MANIFEST")).unwrap()[4..6], [2, 1], "only the feature for AppendMany");
    for path in [&from, &again, &back] {
        assert!(moments == every_moment(path));
        let store = open(path).unwrap();
        for id in ["late", "later"] {
            assert!(store.get_state(id).unwrap().as_ref() == Some(&value));
        }
    }
    assert!(!back.join("state.journal").exists());
}

#[test]
fn a_copy_that_differs_never_becomes_a_store() {
    let dir = TempDir::new().unwrap();
    let [first, whole, patches] = ["first", "whole", "patches"].map(|name| dir.path().join(name));
    fill(&open(&first).unwrap());
    convert(&first, &whole, Form::Whole).unwrap();
    copy_records(&whole, &patches, PATCHES).unwrap();
    // The payload of the first message, with a checksum that fits again.
    let path = patches.join("records.log");
    let mut log = fs::read(&path).unwrap();
    let at = log.windows(9).position(|bytes| bytes == b"message 0").unwrap();
    log[at + 8] = b'1';
    let end = at + 9 + 4;
    let start = log[..at].windows(4).rposition(|bytes| bytes == b"REC\0").unwrap();
    let crc = crc32fast::hash(&log[start..end]).to_le_bytes();
    log[end..end + 4].copy_from_slice(&crc);
    fs::write(&path, log).unwrap();
    let error = convert(&whole, &patches, PATCHES).unwrap_err().to_string();
    assert!(error.contains("isn't the same record"), "{error}");
    assert!(open(&patches).is_err());
}

/// A kill leaves part of the last record, and a power cut may bring back the
/// rest of it as zeros. Beside a program it can be one that is being written.
#[test]
fn a_last_record_that_is_not_whole_is_left_to_the_open() {
    let dir = TempDir::new().unwrap();
    let [first, from] = ["first", "from"].map(|name| dir.path().join(name));
    fill(&open(&first).unwrap());
    // As a release before patches wrote it.
    convert(&first, &from, Form::Whole).unwrap();
    let moments = every_moment(&from);
    let forms = [("patches", PATCHES), ("whole", Form::Whole)];
    let copy = |name: String, form: Form| {
        let to = dir.path().join(name);
        copy_records(&from, &to, form).unwrap();
        fs::read(to.join("records.log")).unwrap()
    };
    let wholes = forms.map(|(name, form)| copy(format!("{name} before"), form));
    open(&from).unwrap().append(RecordInput::json("note", &[1, 2]).unwrap()).unwrap();
    let path = from.join("records.log");
    let log = fs::read(&path).unwrap();
    let at = log.windows(4).rposition(|bytes| bytes == b"REC\0").unwrap();
    let encoding = at + 38 + 2 + "note".len();
    let front = |end: usize| [&log[..end], &vec![0; encoding + 1 + 4 + 2 + 2 + 4 - end][..]].concat();
    // A raw one can be empty, but not where its flags say that it was to be
    // sealed.
    let mut raw = front(encoding + 1);
    raw[at + 5] = 1;
    raw[encoding] = 2;
    // Zeros from the version, the number, the type or the payload's length on.
    let fronts = [at + 5, at + 20, encoding - 2, encoding + 1].map(front).into_iter().chain([raw]);
    let zeroed = fronts.flat_map(|front| [[&front[..], &[0; 30]].concat(), front]);
    let cut = [at + 2, at + 30, encoding + 3, log.len() - 1].map(|end| log[..end].to_vec());
    for (n, log) in zeroed.chain(cut).enumerate() {
        fs::write(&path, log).unwrap();
        let before = bytes(&from);
        for ((name, form), whole) in forms.iter().zip(&wholes) {
            let to = dir.path().join(format!("{name} {n}"));
            let error = convert(&from, &to, *form).unwrap_err().to_string();
            assert!(error.contains("open the store, which cuts it off"), "{name} {n}: {error}");
            assert!(copy(format!("{name} {n}"), *form) == *whole, "{name} {n}");
            assert!(open(&to).is_err(), "a copy that stopped isn't a store");
        }
        assert!(before == bytes(&from), "the store is only read");
    }

    assert!(open(&from).unwrap().recovery().is_some());
    assert!(moments == every_moment(&from));
    // One that stopped goes on.
    for (name, form) in forms {
        let to = dir.path().join(format!("{name} 0"));
        convert(&from, &to, form).unwrap();
        assert!(open(&to).unwrap().recovery().is_none());
        assert!(moments == every_moment(&to), "{name}");
    }

    // One that `state.bin` names.
    let store = open(&from).unwrap();
    store.update_state("small", StateOperation::Set(b"1".to_vec())).unwrap();
    store.checkpoint().unwrap();
    drop(store);
    let log = fs::read(&path).unwrap();
    fs::write(&path, &log[..log.len() - 10]).unwrap();
    for (name, form) in forms {
        let error = convert(&from, &dir.path().join(format!("{name} without it")), form).unwrap_err().to_string();
        assert!(error.contains("open the store, which cuts it off"), "{name}: {error}");
    }
}

/// A power cut can take the last records of a store that was copied while a
/// program wrote it.
#[test]
fn a_copy_that_is_ahead_of_its_store_says_so() {
    let dir = TempDir::new().unwrap();
    let [from, to] = ["from", "to"].map(|name| dir.path().join(name));
    let store = open(&from).unwrap();
    fill(&store);
    store.checkpoint().unwrap();
    let path = from.join("records.log");
    let kept = fs::metadata(&path).unwrap().len();
    store.append(RecordInput::raw("message", vec![1])).unwrap();
    store.sync().unwrap();
    copy_records(&from, &to, PATCHES).unwrap();
    drop(store);
    fs::OpenOptions::new().write(true).open(&path).unwrap().set_len(kept).unwrap();
    let error = convert(&from, &to, PATCHES).unwrap_err().to_string();
    assert!(error.contains("copy to an empty directory"), "{error}");
    assert!(open(&to).is_err(), "a copy that stopped isn't a store");
}

/// What a sync left in the log alone stands behind the end of `branches.bin`,
/// and a copy gets one without it.
#[test]
fn a_store_that_lost_saved_records_is_opened_before_it_is_copied() {
    let dir = TempDir::new().unwrap();
    let [first, from] = ["first", "from"].map(|name| dir.path().join(name));
    let store = open(&first).unwrap();
    fill(&store);
    store.checkpoint().unwrap();
    let ends = [1, 2].map(|n| {
        store.append(RecordInput::raw("message", vec![n])).unwrap();
        store.sync().unwrap();
        fs::metadata(first.join("records.log")).unwrap().len()
    });
    // As a kill leaves it.
    fs::create_dir_all(from.join("blobs")).unwrap();
    for file in ["MANIFEST", "state.bin", "state.journal", "branches.bin", "records.log"] {
        fs::copy(first.join(file), from.join(file)).unwrap();
    }
    convert(&from, &dir.path().join("nothing is missing"), PATCHES).unwrap();

    let log = fs::OpenOptions::new().write(true).open(from.join("records.log")).unwrap();
    log.set_len(ends[0]).unwrap();
    let before = bytes(&from);
    let copies = [("patches", PATCHES), ("whole", Form::Whole)].map(|(name, form)| (dir.path().join(name), form));
    for (to, form) in &copies {
        let error = convert(&from, to, *form).unwrap_err().to_string();
        assert!(error.contains("open the store, which says what is missing"), "{error}");
        assert!(open(to).is_err(), "a copy that stopped isn't a store");
    }
    assert!(before == bytes(&from), "the store is only read");

    assert!(open(&from).unwrap().recovery().unwrap().missing.is_some());
    let moments = every_moment(&from);
    for (to, form) in &copies {
        assert_eq!(convert(&from, to, *form).unwrap().records, 0);
        assert!(moments == every_moment(to));
    }
}

/// The records of the two forms differ in what their checksums cover, and an
/// earlier release would take the patches' for damaged ones.
#[test]
fn a_copy_that_stopped_goes_on_in_its_own_form_alone() {
    let dir = TempDir::new().unwrap();
    let from = dir.path().join("from");
    fill(&open(&from).unwrap());
    let flags = |path: &Path| fs::read(path.join("records.log")).unwrap()[5];
    for (n, (form, other, sealed)) in [(PATCHES, Form::Whole, 1), (Form::Whole, PATCHES, 0)].into_iter().enumerate() {
        let to = dir.path().join(n.to_string());
        copy_records(&from, &to, form).unwrap();
        let error = convert(&from, &to, other).unwrap_err().to_string();
        assert!(error.contains("in the other form"), "{error}");
        convert(&from, &to, form).unwrap();
        assert_eq!(flags(&to), sealed);
        assert!(every_moment(&from) == every_moment(&to));
    }
}

#[test]
fn a_copy_is_made_beside_a_writer_goes_on_after_a_stop_and_is_no_store_until_it_is_whole() {
    let dir = TempDir::new().unwrap();
    let [first, whole, patches] = ["first", "whole", "patches"].map(|name| dir.path().join(name));
    fill(&open(&first).unwrap());
    convert(&first, &whole, Form::Whole).unwrap();
    let store = open(&whole).unwrap();
    let copied = copy_records(&whole, &patches, PATCHES).unwrap();
    assert!(convert(&whole, &patches, PATCHES).is_err(), "the store is open");
    assert!(open(&patches).is_err(), "a copy without a MANIFEST isn't a store");
    store.update_state("table", StateOperation::Set(json(&rows(602, 0)))).unwrap();
    drop(store);
    // The copy stopped inside a record.
    let log = fs::OpenOptions::new().write(true).open(patches.join("records.log")).unwrap();
    log.set_len(copied.log_after - 10).unwrap();
    let done = convert(&whole, &patches, PATCHES).unwrap();
    assert_eq!((done.found, done.records), (copied.records - 1, 2));
    assert!(every_moment(&whole) == every_moment(&patches));
    assert!(convert(&whole, &patches, PATCHES).is_err(), "never over a store");
}
