//! A store that names places keeps what changed in its state index in
//! `state.journal`, and writes `state.bin` whole only once the journal has
//! grown as large. Whatever stops it, an open finds what a store without a
//! journal finds, or refuses.

use chronicle::{
    BranchId, StateOperation, StateRegistration, StateSelection, StateStrategy, Store, StoreConfig, StoreError,
};
use std::fs;
use std::path::{Path, PathBuf};
use tempfile::TempDir;

const APPEND_LOG: StateStrategy = StateStrategy::AppendLog { delta_snapshot_every: 7, full_snapshot_every: 3 };

fn config(path: &Path) -> StoreConfig {
    StoreConfig { path: path.to_path_buf(), blob_cache_size: 4, create_if_missing: true }
}

fn register(store: &Store, id: &str, strategy: StateStrategy) {
    store.register_state(StateRegistration { id: id.into(), strategy, initial_value: None }).unwrap();
}

fn set(store: &Store, id: &str, value: &str) {
    store.update_state(id, StateOperation::Set(value.as_bytes().to_vec())).unwrap();
}

/// A store with a journal, whose `state.bin` holds `states` states.
fn journaled(path: &Path, states: usize) -> Store {
    let store = Store::create(config(path)).unwrap();
    register(&store, "list", StateStrategy::List);
    for n in 0..states {
        set(&store, &format!("state-{n}"), "0");
    }
    store.checkpoint().unwrap();
    store
}

/// The store's files as a process that dies now leaves them.
fn killed(store: &Path, to: &Path) -> PathBuf {
    fs::create_dir_all(to.join("blobs")).unwrap();
    for entry in fs::read_dir(store).unwrap() {
        let entry = entry.unwrap();
        if entry.file_type().unwrap().is_file() && entry.file_name() != "LOCK" {
            fs::copy(entry.path(), to.join(entry.file_name())).unwrap();
        }
    }
    to.to_path_buf()
}

fn read(dir: &Path, file: &str) -> Vec<u8> {
    fs::read(dir.join(file)).unwrap()
}

struct Dice(u64);

impl Dice {
    fn roll(&mut self, bound: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % bound.max(1) as u64) as usize
    }
}

/// An ID so long that a few hundred changes fill the journal.
fn long(n: usize) -> String {
    format!("state-{n}-{}", "x".repeat(300))
}

/// One of six states of two jobs, which can end.
fn job(n: usize) -> String {
    format!("job/{}/{}", n % 2, n % 6)
}

/// Every branch, the one the store is on, and each branch's states.
fn check(store: &Store, twin: &Store, what: &str) {
    let branches = |store: &Store| {
        let mut branches: Vec<_> = store.list_branches().into_iter().map(|b| (b.id, b.name)).collect();
        branches.sort();
        branches
    };
    assert_eq!(branches(store), branches(twin), "{what}");
    assert_eq!(store.current_branch().name, twin.current_branch().name, "{what}");
    for (branch, name) in branches(twin) {
        for id in (0..12).map(long).chain((0..6).map(job)).chain(["list".into()]) {
            let (got, expected) = (store.get_state_on(branch, &id).unwrap(), twin.get_state_on(branch, &id).unwrap());
            assert!(got == expected, "{what}: {id} on {name}");
        }
        assert_eq!(store.get_state_len_on(branch, "list").unwrap(), twin.get_state_len_on(branch, "list").unwrap());
    }
}

#[test]
fn a_store_reads_as_its_twin_without_a_journal_after_every_kill() {
    let (mut lines, mut wholes, mut ended) = (0, 0, 0);
    for seed in 1..=4u64 {
        let dir = TempDir::new().unwrap();
        let paths = [dir.path().join("store"), dir.path().join("twin")];
        let mut stores = paths.each_ref().map(|path| Store::create(config(path)).unwrap());
        for (store, strategy) in stores.iter().zip([StateStrategy::List, APPEND_LOG]) {
            register(store, "list", strategy);
            (0..6).for_each(|n| register(store, &job(n), StateStrategy::Snapshot));
        }
        let mut dice = Dice(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        let mut branches = vec!["main".to_string()];
        let mut registered = 0;
        for step in 0..400 {
            let files = ["state.bin", "state.journal"].map(|file| fs::read(paths[0].join(file)).unwrap_or_default());
            let roll = dice.roll(30);
            let (a, b) = (dice.roll(12), dice.roll(branches.len()));
            for (i, store) in stores.iter().enumerate() {
                match roll {
                    0..=7 => set(store, &long(a), &step.to_string()),
                    8 | 9 => set(store, &job(a), &step.to_string()),
                    10..=16 => {
                        let item = format!("{{\"n\":{step}}}").into_bytes();
                        store.update_state("list", StateOperation::Append(item)).unwrap();
                    }
                    17 if store.get_state_len("list").unwrap().unwrap_or(0) > 0 => {
                        store.update_state("list", StateOperation::Redact { start: a, end: a + 2 }).unwrap();
                    }
                    18 | 19 => {
                        store.create_branch(&format!("b{step}"), Some(&branches[b])).unwrap();
                    }
                    20 => {
                        let some = StateSelection {
                            state_ids: vec!["list".into()],
                            state_prefixes: vec!["state-1".into(), "job/0/".into()],
                        };
                        store.create_branch_with_states(&format!("b{step}"), Some(&branches[b]), &some).unwrap();
                    }
                    21 | 22 => {
                        store.switch_branch(&branches[b]).unwrap();
                    }
                    23 if branches[b] != "main" && branches[b] != store.current_branch().name => {
                        store.delete_branch(&branches[b]).unwrap();
                    }
                    24 if registered < 12 => {
                        register(store, &long(registered), StateStrategy::Snapshot);
                    }
                    25 => {
                        let strategy = StateStrategy::AppendLog { delta_snapshot_every: 5 + a as u64, full_snapshot_every: 3 };
                        store.update_state_strategy("list", if i == 0 && a % 2 == 0 { StateStrategy::List } else { strategy }).unwrap();
                    }
                    26 => drop(store.get_state_len("list").unwrap()),
                    27 => store.checkpoint().unwrap(),
                    // The twin's states never end, and read the same.
                    28 if i == 0 => ended += store.end_states(&format!("job/{}", a % 2)).unwrap(),
                    _ => store.sync().unwrap(),
                }
            }
            match roll {
                18..=20 => branches.push(format!("b{step}")),
                23 if branches[b] != "main" && branches[b] != stores[0].current_branch().name => drop(branches.remove(b)),
                24 => registered += 1,
                _ => {}
            }
            let now = ["state.bin", "state.journal"].map(|file| fs::read(paths[0].join(file)).unwrap_or_default());
            wholes += usize::from(now[0] != files[0]);
            lines += usize::from(now[0] == files[0] && now[1] != files[1]);

            let what = format!("seed {seed}, step {step}");
            if step % 4 == 0 {
                check(&stores[0], &stores[1], &what);
            }
            if step % 9 == 0 {
                let copy = killed(&paths[0], &dir.path().join(format!("killed-{step}")));
                let opened = Store::open(config(&copy)).unwrap();
                check(&opened, &stores[1], &format!("{what}, killed"));
                let held = [&opened, &stores[0]].map(|store| store.stats().unwrap().state_slot_count);
                assert_eq!(held[0], held[1], "{what}, killed: states that haven't ended");
            }
            match dice.roll(25) {
                0 => {
                    drop(stores);
                    stores = paths.each_ref().map(|path| Store::open(config(path)).unwrap());
                }
                // The killed store goes on where it stopped.
                1 => {
                    let copy = killed(&paths[0], &dir.path().join(format!("goes-on-{step}")));
                    let [store, twin] = stores;
                    drop(store);
                    fs::rename(&paths[0], dir.path().join(format!("closed-{step}"))).unwrap();
                    fs::rename(copy, &paths[0]).unwrap();
                    stores = [Store::open(config(&paths[0])).unwrap(), twin];
                }
                _ => {}
            }
        }
    }
    assert!(lines > 10 * wholes, "{lines} lines and {wholes} whole files: the journal was hardly used");
    assert!(wholes > 0 && ended > 20, "{wholes} whole files, {ended} ended states");
}

/// A save syncs the log, then writes `state.bin` or a line of the journal,
/// then `branches.bin`. A kill between any two of them, or in the middle of
/// one, leaves each branch as it was before the change or after it.
#[test]
fn a_kill_at_any_step_of_a_save_leaves_each_branch_whole() {
    type Change<'a> = &'a dyn Fn(&Store, usize);
    let changes: [(&str, Change); 6] = [
        ("branch", &|store, round| {
            for n in 0..150 {
                set(store, &format!("state-{n}"), &round.to_string());
            }
            store.create_branch(&format!("b{round}"), None).unwrap();
        }),
        ("register", &|store, round| register(store, &format!("new-{round}"), StateStrategy::Snapshot)),
        ("update", &|store, round| {
            set(store, "state-7", &format!("\"{round}\""));
            store.checkpoint().unwrap();
        }),
        ("switch", &|store, round| {
            store.switch_branch(&format!("b{round}")).unwrap();
            set(store, "state-9", &format!("\"on b{round}\""));
            store.switch_branch("main").unwrap();
        }),
        ("delete", &|store, round| {
            if round >= 2 {
                store.delete_branch(&format!("b{}", round - 2)).unwrap();
            }
        }),
        ("end", &|store, round| {
            if round == 0 {
                register(store, "job/log", APPEND_LOG);
            }
            store.update_state("job/log", StateOperation::Append(round.to_string().into_bytes())).unwrap();
            store.checkpoint().unwrap();
            assert_eq!(store.end_states("job").unwrap(), 1);
            store.checkpoint().unwrap();
        }),
    ];
    let values = |store: &Store| {
        let branches = store.list_branches().into_iter();
        let ids = ["state-0", "state-7", "state-9", "state-149", "state-150", "state-299", "job/log"];
        let states = |branch| ids.map(|id| store.get_state_on(branch, id).unwrap());
        branches.map(|branch| (branch.name, states(branch.id))).collect::<std::collections::BTreeMap<_, _>>()
    };

    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = journaled(&path, 300);
    let (mut lines, mut wholes, mut images) = (0, 0, 0);
    for round in 0..16 {
        for (what, change) in changes {
            let was = values(&store);
            let before = killed(&path, &dir.path().join(format!("{what}-{round}")));
            change(&store, round);
            let now = values(&store);
            // The log is synced first. The other files change in this order.
            let steps: Vec<(&str, Vec<u8>)> = ["state.bin", "state.journal", "branches.bin"]
                .into_iter()
                .filter(|file| fs::read(before.join(file)).ok() != fs::read(path.join(file)).ok())
                .map(|file| (file, read(&path, file)))
                .collect();
            let is_whole = steps.iter().any(|(file, _)| *file == "state.bin");
            wholes += usize::from(is_whole);
            lines += usize::from(!is_whole && steps.iter().any(|(file, _)| *file == "state.journal"));

            for done in 0..=steps.len() {
                for half in [false, true] {
                    let what = format!("round {round}, {what}: {done} of {} steps, half of the next: {half}", steps.len());
                    images += 1;
                    let image = killed(&before, &dir.path().join(format!("image-{images}")));
                    fs::copy(path.join("records.log"), image.join("records.log")).unwrap();
                    for (file, bytes) in &steps[..done] {
                        fs::write(image.join(file), bytes).unwrap();
                    }
                    match steps.get(done).filter(|_| half) {
                        // The journal grows in place, unless its first line makes the file.
                        Some(("state.journal", bytes)) if bytes.starts_with(&fs::read(before.join("state.journal")).unwrap_or_default()) => {
                            let old = fs::metadata(before.join("state.journal")).map_or(0, |found| found.len() as usize);
                            if old > 0 {
                                fs::write(image.join("state.journal"), &bytes[..(old + bytes.len()) / 2]).unwrap();
                            }
                        }
                        Some((_, bytes)) => {
                            fs::write(image.join(".chronicle-checkpoint-1"), &bytes[..bytes.len() / 2]).unwrap();
                        }
                        None => {}
                    }
                    let opened = Store::open(config(&image)).unwrap_or_else(|error| panic!("{what}: {error}"));
                    for (branch, found) in values(&opened) {
                        let expected = now.get(&branch).or(was.get(&branch));
                        assert_eq!(Some(&found), expected, "{what}: {branch}");
                    }
                    assert!(done < steps.len() || values(&opened) == now, "{what}");
                    assert_eq!(opened.end_states("job").unwrap(), 0, "{what}: an ended state is back");
                    drop(opened);
                    let again = Store::open(config(&image)).unwrap_or_else(|error| panic!("{what}, again: {error}"));
                    assert_eq!(values(&again).len(), again.list_branches().len(), "{what}");
                }
            }
        }
    }
    assert!(lines >= 20 && wholes >= 2, "{lines} lines and {wholes} whole files");
}

/// What the journal is for: a small change costs its own size, not that of
/// all heads, and it isn't written again by an open or a close.
#[test]
fn a_small_change_leaves_state_bin_alone() {
    let dir = TempDir::new().unwrap();
    let store = journaled(dir.path(), 5000);
    let whole = read(dir.path(), "state.bin");
    assert!(whole.len() > 100_000, "{}", whole.len());
    let some = StateSelection { state_ids: vec!["state-7".into()], state_prefixes: vec![] };
    store.create_branch_with_states("small", None, &some).unwrap();
    register(&store, "new", StateStrategy::Snapshot);
    set(&store, "state-3", "1");
    store.checkpoint().unwrap();
    let journal = read(dir.path(), "state.journal");
    assert!(journal.len() < 400, "{} bytes for two heads", journal.len());
    drop(store);
    for _ in 0..3 {
        let store = Store::open(config(dir.path())).unwrap();
        assert_eq!(store.get_state("state-3").unwrap().unwrap(), b"1");
        let small = store.get_branch("small").unwrap().id;
        assert_eq!(store.get_state_on(small, "state-7").unwrap().unwrap(), b"0");
        assert_eq!(store.get_state_on(small, "state-3").unwrap(), None);
        let again = StateRegistration { id: "new".into(), strategy: StateStrategy::Snapshot, initial_value: None };
        assert!(matches!(store.register_state(again), Err(StoreError::StateExists(_))));
        store.sync().unwrap();
        store.checkpoint().unwrap();
    }
    assert!(read(dir.path(), "state.bin") == whole);
    assert!(read(dir.path(), "state.journal") == journal);
}

/// Together the two files stay within a few times the size of the heads.
#[test]
fn a_full_journal_becomes_a_new_state_bin() {
    let dir = TempDir::new().unwrap();
    let store = journaled(dir.path(), 400);
    let first = read(dir.path(), "state.bin");
    let mut wholes = 0;
    let mut before = first.clone();
    for round in 0..40 {
        for n in 0..100 {
            set(&store, &format!("state-{n}"), &round.to_string());
        }
        store.checkpoint().unwrap();
        let now = read(dir.path(), "state.bin");
        wholes += usize::from(now != before);
        before = now;
        let journal = fs::metadata(dir.path().join("state.journal")).map_or(0, |found| found.len());
        assert!(journal <= 1 << 16, "round {round}: {journal} bytes");
    }
    assert!((1..=10).contains(&wholes), "{wholes} whole files in 40 rounds");
    drop(store);
    let store = Store::open(config(dir.path())).unwrap();
    assert_eq!(store.get_state("state-99").unwrap().unwrap(), b"39");
    assert_eq!(store.get_state("state-100").unwrap().unwrap(), b"0");
}

/// The last line cut, damaged or gone with the whole file. Updates are in the
/// log, so an open gives them again. What a new branch starts with isn't, nor
/// is a registration or a strategy: `branches.bin` says that it was there, and
/// the open refuses. Before `branches.bin` was saved, it never happened.
#[test]
fn a_lost_last_line_is_noticed_unless_the_log_gives_it_back() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = journaled(&path, 20);
    let first = store.append(chronicle::RecordInput::raw("event", b"1".to_vec())).unwrap();
    set(&store, "state-1", "1");
    store.checkpoint().unwrap();
    let mut images = 0;
    // A copy whose journal ends before `line`, in it, or with it damaged.
    let mut damaged = |from: &Path, line: usize| -> Vec<(String, PathBuf)> {
        let whole = read(from, "state.journal");
        assert!(line < whole.len());
        let mut journals: Vec<_> =
            [line, line + 5, whole.len() - 1].map(|cut| (format!("cut at {cut} of {}", whole.len()), whole[..cut].to_vec())).into();
        for at in [line, line + 6, line + 13, whole.len() - 1] {
            let mut bytes = whole.clone();
            bytes[at] ^= 1;
            journals.push((format!("byte {at} of {}", whole.len()), bytes));
        }
        let copies = journals.into_iter().map(|(what, bytes)| {
            images += 1;
            let copy = killed(from, &dir.path().join(format!("image-{images}")));
            fs::write(copy.join("state.journal"), bytes).unwrap();
            (what, copy)
        });
        copies.collect()
    };
    // Only bytes that are there can be damaged. Both say what to do.
    let refused = |copy: &Path, line: usize, what: &str| {
        let error = Store::open(config(copy)).err().unwrap_or_else(|| panic!("{what}: opened"));
        let is_longer = fs::metadata(copy.join("state.journal")).is_ok_and(|found| found.len() > line as u64);
        assert_eq!(matches!(error, StoreError::Corruption(_)), is_longer, "{what}: {error}");
        assert_eq!(matches!(error, StoreError::MixedFiles(_)), !is_longer, "{what}: {error}");
        assert!(error.to_string().contains("what branches.bin was saved after"), "{what}: {error}");
        assert!(error.to_string().contains("lose the store and copy all of it again"), "{what}: {error}");
    };
    let without_journal = |from: &Path, to: &str| {
        let copy = killed(from, &dir.path().join(to));
        fs::rename(copy.join("state.journal"), copy.join("moved")).unwrap();
        copy
    };

    let line = read(&path, "state.journal").len();
    set(&store, "state-1", "2");
    store.checkpoint().unwrap();
    let updated = killed(&path, &dir.path().join("updated"));
    let gone = without_journal(&updated, "updated-gone");
    for (what, copy) in damaged(&updated, line).into_iter().chain([("no journal".into(), gone)]) {
        for _ in 0..2 {
            let store = Store::open(config(&copy)).unwrap_or_else(|error| panic!("{what}: {error}"));
            assert_eq!(store.get_state("state-1").unwrap().unwrap(), b"2", "{what}");
        }
    }

    let there = |store: &Store, change: &str| match change {
        "branch" | "branch at" => store.get_branch(change).is_some_and(|branch| {
            assert_eq!(store.get_state_on(branch.id, "state-7").unwrap().unwrap(), b"0", "{change}");
            true
        }),
        "register" => {
            let again = StateRegistration { id: "new".into(), strategy: StateStrategy::Snapshot, initial_value: None };
            matches!(store.register_state(again), Err(StoreError::StateExists(_)))
        }
        // No call gives a strategy, but the refusal of another kind names it.
        _ => {
            let refused = store.update_state_strategy("list", StateStrategy::Snapshot).unwrap_err().to_string();
            assert!(refused.contains("(AppendLog") || refused.contains("(List"), "{refused}");
            refused.contains("(AppendLog")
        }
    };
    for change in ["branch", "branch at", "register", "strategy"] {
        let before = killed(&path, &dir.path().join(format!("before {change}")));
        let line = read(&path, "state.journal").len();
        match change {
            "branch" => drop(store.create_branch(change, None).unwrap()),
            "branch at" => drop(store.create_branch_at(change, "main", first.sequence).unwrap()),
            "register" => register(&store, "new", StateStrategy::Snapshot),
            _ => store.update_state_strategy("list", APPEND_LOG).unwrap(),
        }
        let after = killed(&path, &dir.path().join(format!("after {change}")));
        for (what, copy) in damaged(&after, line) {
            refused(&copy, line, &format!("{change}, {what}"));
            fs::copy(before.join("branches.bin"), copy.join("branches.bin")).unwrap();
            let store = Store::open(config(&copy)).unwrap_or_else(|error| panic!("{change}, {what}: {error}"));
            assert!(!there(&store, change), "{change}, {what}");
        }
        refused(&without_journal(&after, &format!("{change} gone")), line, change);

        // Killed before `branches.bin` was saved, and opened again: then what
        // the line holds shows, so from the next save on it can't be lost.
        let shown = killed(&after, &dir.path().join(format!("shown {change}")));
        fs::copy(before.join("branches.bin"), shown.join("branches.bin")).unwrap();
        let reopened = Store::open(config(&shown)).unwrap();
        if !change.starts_with("branch") {
            assert!(there(&reopened, change), "{change}");
            reopened.checkpoint().unwrap();
            for (what, copy) in damaged(&shown, line) {
                refused(&copy, line, &format!("{change}, shown, {what}"));
            }
        }

        // An update after it: only that line is lost, and the log has it.
        let line = read(&path, "state.journal").len();
        let value = format!("\"after {change}\"");
        set(&store, "state-1", &value);
        store.checkpoint().unwrap();
        for (what, copy) in damaged(&path, line) {
            let store = Store::open(config(&copy)).unwrap_or_else(|error| panic!("after {change}, {what}: {error}"));
            assert_eq!(store.get_state("state-1").unwrap().unwrap(), value.as_bytes(), "{change}, {what}");
            assert!(there(&store, change), "after {change}, {what}");
        }
    }
    assert_eq!(read(&path, "state.bin"), read(&updated, "state.bin"), "all of it went to one journal");
}

/// A kill between a new `state.bin` and `branches.bin` leaves one that nothing
/// names. The store goes on with it, so from the next save on it can't be lost.
#[test]
fn a_state_bin_that_a_kill_left_is_named_by_the_next_save() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = Store::create(config(&path)).unwrap();
    set(&store, "state-1", "1");
    store.checkpoint().unwrap();
    let before = read(&path, "branches.bin");
    register(&store, "list", StateStrategy::List);
    store.checkpoint().unwrap();
    let copy = killed(&path, &dir.path().join("copy"));
    fs::write(copy.join("branches.bin"), before).unwrap();

    let store = Store::open(config(&copy)).unwrap();
    set(&store, "state-1", "2");
    store.checkpoint().unwrap();
    drop(store);
    for file in ["state.bin", "state.journal"] {
        fs::rename(copy.join(file), copy.join(format!("moved-{file}"))).unwrap();
    }
    let refused = Store::open(config(&copy)).err().expect("a store without its state files opened");
    assert!(matches!(refused, StoreError::MixedFiles(_)), "{refused}");
}

#[test]
fn files_that_dont_belong_together_are_refused() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = journaled(&path, 1000);
    let early = killed(&path, &dir.path().join("early"));
    let mut round = 0;
    while read(&path, "state.bin") == read(&early, "state.bin") {
        round += 1;
        for n in 0..500 {
            set(&store, &format!("state-{n}"), &round.to_string());
        }
        store.checkpoint().unwrap();
    }
    set(&store, "state-1", "last");
    drop(store);
    let refusal = |what: &str, change: &dyn Fn(&Path)| {
        let copy = killed(&path, &dir.path().join(what));
        change(&copy);
        let log = [read(&copy, "records.log"), b"torn".to_vec()].concat();
        fs::write(copy.join("records.log"), &log).unwrap();
        let refused = Store::open(config(&copy)).err().unwrap_or_else(|| panic!("{what}: opened"));
        assert!(read(&copy, "records.log") == log, "{what}: a refused open leaves the log as it was");
        if let Some((_, file)) = what.split_once("a changed byte in ") {
            assert!(matches!(refused, StoreError::Corruption(_)), "{what}: {refused}");
            assert!(refused.to_string().contains(&format!("{file} is damaged")), "{what}: {refused}");
        } else {
            assert!(matches!(refused, StoreError::MixedFiles(_)), "{what}: {refused}");
            assert!(refused.to_string().contains("state.bin"), "{what}: {refused}");
        }
    };
    refusal("an older state.bin", &|copy| {
        fs::copy(early.join("state.bin"), copy.join("state.bin")).unwrap();
    });
    refusal("no state.bin", &|copy| {
        fs::rename(copy.join("state.bin"), copy.join("moved")).unwrap();
    });
    refusal("a changed byte in branches.bin", &|copy| {
        let mut bytes = read(copy, "branches.bin");
        let at = bytes.windows(4).position(|name| name == b"main").unwrap();
        bytes[at] = b'r';
        fs::write(copy.join("branches.bin"), bytes).unwrap();
    });
    let without_state_files = |copy: &Path| {
        for file in ["state.bin", "state.journal"] {
            fs::rename(copy.join(file), copy.join(format!("moved-{file}"))).unwrap();
        }
    };
    refusal("neither state file", &without_state_files);
    refusal("neither state file, and a torn note behind branches.bin", &|copy| {
        without_state_files(copy);
        fs::write(copy.join("branches.bin"), [read(copy, "branches.bin"), vec![0; 32]].concat()).unwrap();
    });
    refusal("a changed byte in state.bin", &|copy| {
        let mut bytes = read(copy, "state.bin");
        let at = bytes.windows(8).position(|name| name == b"state-77").unwrap();
        bytes[at + 7] = b'8';
        fs::write(copy.join("state.bin"), bytes).unwrap();
    });
    // Both files from before: they lack only updates, and those are in the log.
    let older = killed(&path, &dir.path().join("both older"));
    for file in ["state.bin", "state.journal"] {
        fs::copy(early.join(file), older.join(file)).unwrap();
    }
    for path in [&path, &older] {
        let store = Store::open(config(path)).unwrap();
        assert_eq!(store.get_state("state-1").unwrap().unwrap(), b"last");
        assert_eq!(store.get_state("state-499").unwrap().unwrap(), round.to_string().as_bytes());
    }
}

/// A copy made while the store is written takes each file from a moment of its
/// own. Whatever the mix, an open reads what the log holds, on every branch
/// and with every registration that `branches.bin` was saved after, or it says
/// that the store has to be copied again.
#[test]
fn files_from_different_moments_read_right_or_ask_for_a_new_copy() {
    const FILES: [&str; 4] = ["records.log", "state.bin", "state.journal", "branches.bin"];
    type Values = std::collections::BTreeMap<String, Vec<Option<Vec<u8>>>>;
    let values = |store: &Store| -> Values {
        let states = |id| (0..6).map(|n| store.get_state_on(id, &format!("state-{n}")).unwrap()).collect();
        store.list_branches().into_iter().map(|branch| (branch.name, states(branch.id))).collect()
    };
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = Store::create(config(&path)).unwrap();
    let save = || store.checkpoint().unwrap();
    // So much that the journal has no room for it.
    let save_whole = |states: usize| {
        (0..states).for_each(|n| set(&store, &format!("{n}{}", "x".repeat(2000)), "0"));
        save();
    };
    // The moments: without a journal, its first state.bin, a new branch and a
    // new registration, the next state.bin and then a branch less, the line
    // that drops its heads, and one more state.bin.
    let steps: [&dyn Fn(); 6] = [
        &|| {
            (0..6).for_each(|n| set(&store, &format!("state-{n}"), "\"old\""));
            store.create_branch("old", None).unwrap();
            save();
        },
        &|| {
            register(&store, "list", StateStrategy::List);
            save();
        },
        &|| {
            set(&store, "state-1", "1");
            store.create_branch("child", None).unwrap();
            store.switch_branch("child").unwrap();
            set(&store, "state-2", "2");
            store.switch_branch("main").unwrap();
            register(&store, "new", StateStrategy::Snapshot);
            save();
        },
        &|| {
            save_whole(40);
            set(&store, "state-3", "3");
            save();
            store.delete_branch("old").unwrap();
        },
        &|| {
            set(&store, "state-4", "4");
            save();
        },
        &|| {
            save_whole(80);
            set(&store, "state-5", "5");
            save();
        },
    ];
    let moments: Vec<(PathBuf, Values)> = steps
        .iter()
        .enumerate()
        .map(|(n, step)| {
            step();
            (killed(&path, &dir.path().join(format!("moment-{n}"))), values(&store))
        })
        .collect();
    let wholes: std::collections::HashSet<_> = moments.iter().map(|(moment, _)| read(moment, "state.bin")).collect();
    assert_eq!(wholes.len(), 4, "without a journal, the first with one, and the next two");

    let (mut opened, mut mixed, mut cut) = (0, 0, 0);
    for n in 0..moments.len().pow(4) {
        let from = [0, 1, 2, 3].map(|file| n / moments.len().pow(file) % moments.len());
        let what = format!("{FILES:?} from {from:?}");
        let image = TempDir::new().unwrap();
        fs::create_dir_all(image.path().join("blobs")).unwrap();
        for (file, from) in FILES.iter().chain(&["MANIFEST"]).zip(from.iter().chain(&from[..1])) {
            let _ = fs::copy(moments[*from].0.join(file), image.path().join(file));
        }
        let store = match Store::open(config(image.path())) {
            Ok(store) => store,
            Err(error) => {
                let text = error.to_string();
                // A kill leaves the state files no older than `branches.bin`,
                // and the log no older than they are. Only a deleted branch's
                // heads leave them after `branches.bin` is saved without it.
                let killed = from[0] >= from[1]
                    && from[1] == from[2]
                    && from[2] >= from[3]
                    && (from[2] < 4 || from[3] >= 3);
                assert!(!killed, "{what}: {text}");
                assert!(text.contains("lose the store and copy all of it again"), "{what}: {text}");
                match error {
                    StoreError::MixedFiles(_) => mixed += 1,
                    _ => {
                        assert!(from[0] < from[1].max(from[2]), "{what}: {text}");
                        cut += 1;
                    }
                }
                continue;
            }
        };
        opened += 1;
        // The new branch, which one update was made on.
        let missing = if from[0] >= 2 && from[3] < 2 { vec![(BranchId(3), 1)] } else { Vec::new() };
        assert_eq!(store.recovery().map_or(Vec::new(), |found| found.missing_branches), missing, "{what}");
        for (branch, found) in values(&store) {
            // The branch as the log has it: when it was made, or at the log's end.
            let shows = |(_, values): &(PathBuf, Values)| values.get(&branch).cloned();
            let made = moments.iter().position(|moment| shows(moment).is_some()).unwrap();
            let expected = moments[..=from[0].max(made)].iter().rev().find_map(shows).unwrap();
            assert_eq!(found, expected, "{what}: {branch}");
        }
        for (id, since) in [("list", 1), ("new", 2)] {
            let again = StateRegistration { id: id.into(), strategy: StateStrategy::Snapshot, initial_value: None };
            let registered = matches!(store.register_state(again), Err(StoreError::StateExists(_)));
            assert!(registered || from[3] < since, "{what}: {id} isn't registered");
        }
    }
    assert!(opened > 100 && mixed > 100 && cut > 100, "{opened} opened, {mixed} mixed, {cut} with a log too short");
}

/// Every release opens a store that names no places, so its files stay as
/// they were.
#[test]
fn a_store_without_places_has_no_journal() {
    let dir = TempDir::new().unwrap();
    let store = Store::create(config(dir.path())).unwrap();
    register(&store, "list", APPEND_LOG);
    for n in 0..50 {
        store.update_state("list", StateOperation::Append(n.to_string().into_bytes())).unwrap();
        store.sync().unwrap();
    }
    store.create_branch("child", None).unwrap();
    drop(store);
    assert!(!dir.path().join("state.journal").exists());
    assert_eq!(read(dir.path(), "MANIFEST")[4], 1);
    let bytes = read(dir.path(), "state.bin");
    assert!(!bytes.windows(4).any(|part| part == b"SJB\0"));
}
