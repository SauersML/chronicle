//! A state with the `PatchFromLog` strategy doesn't store again what earlier
//! records brought to the log, and gives back every value.

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use chronicle::convert::{convert, Form, Limits};
use chronicle::{
    BranchId, Record, RecordId, RecordInput, StateOperation, StateRegistration, StateStrategy, Store, StoreConfig,
};
use std::fs;
use std::ops::Range;
use std::path::Path;
use tempfile::TempDir;

fn open(path: &Path) -> Store {
    Store::open_or_create(StoreConfig { path: path.into(), blob_cache_size: 10, create_if_missing: true }).unwrap()
}

fn register(store: &Store, id: &str, strategy: StateStrategy) {
    store.register_state(StateRegistration { id: id.into(), strategy, initial_value: None }).unwrap();
}

fn log_len(path: &Path) -> u64 {
    fs::metadata(path.join("records.log")).unwrap().len()
}

/// A message of about 1 kB, unlike any with another number but for its first
/// 70 bytes, as in a real one.
fn message(n: usize) -> String {
    let word = |k: usize| ((n * 64 + k) as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15).rotate_left(32);
    let text: String = (0..60).map(|k| format!("{:016x}", word(k))).collect();
    format!(r#"{{"role":"user","content":[{{"type":"tool_result","tool_use_id":"toolu_{n}","content":"{text}"}}]}}"#)
}

/// A request with these messages, whose first part never changes.
fn body(messages: &[String]) -> Vec<u8> {
    format!(r#"{{"system":"{}","messages":[{}]}}"#, "Be kind. ".repeat(1_000), messages.join(",")).into_bytes()
}

/// Log messages `n` and following in one of the ways a store has.
fn log_messages(store: &Store, branch: BranchId, n: usize) -> Vec<String> {
    let update = |operation| store.update_state_on(branch, "messages", operation).unwrap();
    let new = message(10 * n);
    let bytes = new.clone().into_bytes();
    match n % 4 {
        0 => drop(store.append(RecordInput::raw("message", bytes)).unwrap()),
        1 => drop(update(StateOperation::Edit { index: 0, new_value: bytes })),
        2 => {
            let more = message(10 * n + 1);
            update(StateOperation::AppendMany(vec![b"1".to_vec(), bytes, more.clone().into_bytes()]));
            return vec![new, more];
        }
        _ => drop(update(StateOperation::Append(bytes))),
    }
    vec![new]
}

#[test]
fn every_value_reads_on_every_branch_live_and_after_a_reopen() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = open(&path);
    register(&store, "messages", StateStrategy::List);
    register(&store, "named", StateStrategy::PatchFromLog);
    store.update_state("messages", StateOperation::Append(b"0".to_vec())).unwrap();
    let mut branches = vec![store.current_branch().id];
    let mut sent: Vec<Vec<String>> = vec![(0..30).map(|n| message(1_000_000 + n)).collect()];
    let mut changes: Vec<(BranchId, Record, Vec<u8>)> = Vec::new();
    let (mut patches, mut bytes) = (0, 0);
    for n in 0..700 {
        let side = if n % 7 == 0 { n % branches.len() } else { 0 };
        let new = log_messages(&store, branches[side], n);
        sent[side].extend(new);
        let from = sent[side].len().saturating_sub(40);
        let value = body(&sent[side][from..]);
        let before = log_len(&path);
        let change = store.update_state_on(branches[side], "named", StateOperation::Set(value.clone())).unwrap();
        let took = log_len(&path) - before;
        if took < value.len() as u64 / 4 {
            (patches, bytes) = (patches + 1, bytes + took);
        }
        changes.push((branches[side], change, value));
        if n == 200 {
            branches.push(store.create_branch("fork", None).unwrap().id);
            sent.push(sent[0].clone());
        }
    }
    // The first, and the first due to be whole again on each branch: what is
    // still in it of the first is text, as no record brought that.
    assert!(patches >= 697, "{patches} patches");
    assert!(bytes / patches < 600, "{} bytes for a body with a new message of 1 kB", bytes / patches);

    let check = |store: &Store, every: usize| {
        for &branch in &branches {
            let last = changes.iter().rfind(|(on, ..)| *on == branch).unwrap();
            assert!(store.get_state_on(branch, "named").unwrap().as_ref() == Some(&last.2));
        }
        for (branch, change, value) in changes.iter().step_by(every) {
            assert!(&store.get_state_at_record_on(*branch, "named", change.id).unwrap() == value, "{}", change.id);
            let read = store.get_state_at_on(*branch, "named", change.sequence).unwrap();
            assert!(read.as_ref() == Some(value), "{}", change.id);
        }
    };
    check(&store, 10);
    drop(store);
    check(&open(&path), 1);

    // There and back, with the values due to be whole again among them.
    let [whole, again] = ["whole", "again"].map(|name| dir.path().join(name));
    convert(&path, &whole, Form::Whole).unwrap();
    check(&open(&whole), 10);
    convert(&path, &again, Form::Patches(Limits::default())).unwrap();
    check(&open(&again), 10);
}

struct Body {
    id: RecordId,
    /// What storing it added to the log.
    took: u64,
    value: Vec<u8>,
}

/// Log a message and a body for each of `turns`. A body has the 30 newest
/// messages, and those of turns 100 to 449 have message 100 too. The bodies
/// after them have a summary that quotes it, which no record has.
fn write_turns(store: &Store, path: &Path, turns: Range<usize>, bodies: &mut Vec<Body>) {
    for n in turns {
        store.update_state("messages", StateOperation::Append(message(n).into_bytes())).unwrap();
        let newest = (n + 1).saturating_sub(30);
        let kept = match n {
            0..450 => (newest > 100).then(|| message(100)),
            _ => Some(format!(r#"{{"role":"user","content":"Before: {}"}}"#, &message(100)[300..700])),
        };
        let messages: Vec<String> = kept.into_iter().chain((newest..n + 1).map(message)).collect();
        bodies.push(store_body(store, path, body(&messages)));
    }
}

fn store_body(store: &Store, path: &Path, value: Vec<u8>) -> Body {
    let before = log_len(path);
    let id = store.update_state("body", StateOperation::Set(value.clone())).unwrap().id;
    Body { id, took: log_len(path) - before, value }
}

/// The bodies that copy nothing: they take their first part of 9 kB, and more.
fn alone(bodies: &[Body]) -> Vec<usize> {
    (1..bodies.len()).filter(|n| bodies[*n].took > 9_000).collect()
}

/// Change a byte of `text`, which the log holds once.
fn damage(path: &Path, text: &str) {
    let log = path.join("records.log");
    let mut bytes = fs::read(&log).unwrap();
    let found: Vec<usize> = (0..bytes.len()).filter(|at| bytes[*at..].starts_with(text.as_bytes())).collect();
    assert_eq!(found.len(), 1, "the text is in the log once");
    bytes[found[0] + text.len() / 2] ^= 1;
    fs::write(&log, bytes).unwrap();
}

/// Check that the bodies `lost` can't be read for a record or a blob they name,
/// and that each other one gives its value: every seventh, and those at both
/// ends of `lost`.
fn check_reach(store: &Store, bodies: &[Body], lost: Range<usize>) {
    for (n, body) in bodies.iter().enumerate() {
        if n % 7 > 0 && n.abs_diff(lost.start) > 1 && n.abs_diff(lost.end) > 1 {
            continue;
        }
        let read = store.get_state_at_record("body", body.id);
        if lost.contains(&n) {
            let error = read.unwrap_err().to_string();
            assert!(error.contains("takes bytes from ") && error.contains("which can't be read"), "body {n}: {error}");
        } else {
            assert!(read.unwrap() == body.value, "body {n}");
        }
    }
}

fn store_of_bodies(path: &Path) -> Store {
    let store = open(path);
    register(&store, "messages", StateStrategy::List);
    register(&store, "body", StateStrategy::PatchFromLog);
    store
}

/// A body made of names alone, but for its first part of 9 kB, names the
/// message again. So no such body ends the damage while the message is in view.
#[test]
fn damage_to_a_message_reaches_the_bodies_that_have_it_and_on_to_the_next_that_copies_nothing() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = store_of_bodies(&path);
    let mut bodies = Vec::new();
    write_turns(&store, &path, 0..700, &mut bodies);
    let alone = alone(&bodies);
    assert!(alone.iter().all(|n| bodies[*n].took < 12_000), "none is stored whole");
    assert!(alone.iter().any(|n| (100..450).contains(n)), "one has the message: {alone:?}");
    let end = *alone.iter().find(|n| **n >= 450).unwrap();

    store.sync().unwrap();
    damage(&path, &message(100));
    check_reach(&store, &bodies, 100..end);
}

/// Three messages share 10 kB: the second comes while the first is in view, and
/// the third takes the first one's place. And each body ends with a note that
/// is the same but for its number, in the place of the one before. Each is
/// named by its own record, so damage to the first of them ends as well.
#[test]
fn damage_ends_also_where_later_messages_have_the_same_text() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = store_of_bodies(&path);
    let same: String = (0..10).map(|n| message(7_000_000 + n).replace('"', "'")).collect();
    let share = |name: &str| format!(r#"{{"role":"user","content":"{name}: {same}"}}"#);
    let note = |n: usize| format!(r#"{{"role":"user","content":"[note {n}: {}]"}}"#, "nothing new here. ".repeat(60));
    let log = |text: &str| drop(store.update_state("messages", StateOperation::Append(text.into())).unwrap());
    let mut bodies = Vec::new();
    for n in 0..700 {
        let new = match n {
            100 => share("the first"),
            120 => share("the second"),
            150 => share("the third"),
            _ => message(n),
        };
        log(&new);
        log(&note(n));
        let newest = (0..n + 1).skip((n + 1).saturating_sub(20)).filter(|n| ![100, 120, 150].contains(n)).map(message);
        let mut messages = Vec::new();
        messages.extend((n >= 150).then(|| share("the third")));
        messages.extend((100..150).contains(&n).then(|| share("the first")));
        messages.extend((n >= 120).then(|| share("the second")));
        messages.extend(newest.chain([note(n)]));
        bodies.push(store_body(&store, &path, body(&messages)));
    }
    let alone = alone(&bodies);
    assert!(alone.iter().all(|n| bodies[*n].took < 14_000), "none has the 10 kB again");
    let end = *alone.iter().find(|n| **n >= 150).unwrap();

    store.sync().unwrap();
    damage(&path, &share("the first"));
    damage(&path, &note(101));
    check_reach(&store, &bodies, 100..end);
}

/// One record brings two messages, and the bodies after the next have only one
/// of them. Its checksum covers both, so a body that copies nothing names
/// neither, and damage to the message that left ends there.
#[test]
fn damage_to_a_message_that_left_ends_though_one_from_its_record_stays() {
    let long: String = (1..4).map(|n| message(8_000_000 + n).replace('"', "'")).collect();
    let pair = [message(8_000_000), format!(r#"{{"role":"user","content":"{long}"}}"#)];
    for stays in [0, 1] {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("store");
        let store = store_of_bodies(&path);
        let log = |operation| drop(store.update_state("messages", operation).unwrap());
        let mut bodies = vec![store_body(&store, &path, body(&[]))];
        log(StateOperation::AppendMany(pair.iter().map(|text| text.clone().into_bytes()).collect()));
        bodies.push(store_body(&store, &path, body(&pair)));
        for n in 0..300 {
            log(StateOperation::Append(message(n).into_bytes()));
            bodies.push(store_body(&store, &path, body(&[pair[stays].clone(), message(n)])));
        }
        let end = *alone(&bodies).iter().find(|n| **n > 1).unwrap();

        store.sync().unwrap();
        damage(&path, &pair[1 - stays]);
        check_reach(&store, &bodies, 1..end);
    }
}

/// A body due to copy nothing is read back before it's stored. That finds the
/// damage, and the body is stored whole.
#[test]
fn damage_that_is_there_while_bodies_are_stored_ends_with_the_next_that_copies_nothing() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = store_of_bodies(&path);
    let mut bodies = Vec::new();
    write_turns(&store, &path, 0..250, &mut bodies);
    damage(&path, &message(100));
    write_turns(&store, &path, 250..700, &mut bodies);

    let end = *alone(&bodies).iter().find(|n| **n >= 250).unwrap();
    assert!(end < 450, "the message is still in view at {end}");
    assert!(bodies[end].took > bodies[end].value.len() as u64, "stored whole: {} bytes", bodies[end].took);
    check_reach(&store, &bodies, 100..end);
}

/// After a start, the value before has to be read from the log. A start itself
/// finds only damage to what the saved index doesn't cover, and refuses it.
#[test]
fn damage_that_a_start_leaves_ends_with_the_first_body_after_it() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let mut bodies = Vec::new();
    {
        let store = store_of_bodies(&path);
        write_turns(&store, &path, 0..250, &mut bodies);
        // A closing store saves its index for so much log.
        store.append(RecordInput::raw("other", vec![7; 1 << 20])).unwrap();
    }
    damage(&path, &message(100));
    let store = open(&path);
    write_turns(&store, &path, 250..350, &mut bodies);

    assert!(bodies[250].took > bodies[250].value.len() as u64, "stored whole: {} bytes", bodies[250].took);
    check_reach(&store, &bodies, 100..250);
}

/// A step names only records before its own, so whatever cuts a log's end off,
/// a kill or `tools/trim-records-log.py`, leaves the names before it whole.
#[test]
fn a_log_that_lost_its_end_gives_every_body_before_the_cut() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let killed = dir.path().join("killed");
    fs::create_dir_all(killed.join("blobs")).unwrap();
    let mut bodies = Vec::new();
    {
        let store = store_of_bodies(&path);
        write_turns(&store, &path, 0..250, &mut bodies);
        // The other files are older than the log's end, as a kill leaves them.
        store.checkpoint().unwrap();
        for file in fs::read_dir(&path).unwrap().map(|file| file.unwrap().path()) {
            if file.is_file() {
                fs::copy(&file, killed.join(file.file_name().unwrap())).unwrap();
            }
        }
        write_turns(&store, &path, 250..350, &mut bodies);
    }
    fs::copy(path.join("records.log"), killed.join("records.log")).unwrap();
    let path = killed;
    let log = fs::OpenOptions::new().write(true).open(path.join("records.log")).unwrap();
    let cut: u64 = bodies[300..].iter().map(|body| body.took).sum();
    log.set_len(log.metadata().unwrap().len() - cut).unwrap();
    drop(log);

    let store = open(&path);
    let left = bodies.iter().take_while(|body| store.get_record(body.id).unwrap().is_some()).count();
    assert!((300..349).contains(&left), "{left} bodies are left");
    bodies.truncate(left);
    check_reach(&store, &bodies, 0..0);
    write_turns(&store, &path, left..left + 100, &mut bodies);
    check_reach(&store, &bodies, 0..0);
}

/// Bodies 100 to 399 have an image that the store has as a blob, and bodies 110
/// to 119 one that it doesn't have. The image leaves with its message, and one
/// that is damaged is lost to the bodies up to the next that copies nothing.
#[test]
fn an_image_is_named_where_the_store_has_it_as_a_blob() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = store_of_bodies(&path);
    let image = |seed: u32| -> Vec<u8> {
        let mixed = |i: u32| (i + seed * 1_000_003).wrapping_mul(0x9E37_79B1);
        (0..30_000).map(|i| ((mixed(i) ^ (mixed(i) >> 15)).wrapping_mul(0x85EB_CA77) >> 24) as u8).collect()
    };
    let block = |content: &[u8]| {
        format!(r#"{{"type":"image","source":{{"type":"base64","data":"{}"}}}}"#, STANDARD.encode(content))
    };
    let hash = store.store_blob(&image(1), "image/png").unwrap();
    let mut bodies = Vec::new();
    for n in 0..600 {
        store.update_state("messages", StateOperation::Append(message(n).into_bytes())).unwrap();
        let mut messages = Vec::new();
        messages.extend((100..400).contains(&n).then(|| block(&image(1))));
        messages.extend((110..120).contains(&n).then(|| block(&image(2))));
        messages.extend((n.saturating_sub(20)..n + 1).map(message));
        bodies.push(store_body(&store, &path, body(&messages)));
    }
    let whole: Vec<usize> = (100..600).filter(|n| bodies[*n].took > 40_000).collect();
    assert_eq!(whole, [110], "only the image that is no blob is stored as text");
    let alone = alone(&bodies);
    assert!(alone.iter().any(|n| (120..400).contains(n)), "one that copies nothing has the image: {alone:?}");
    let end = *alone.iter().find(|n| **n >= 400).unwrap();
    check_reach(&store, &bodies, 0..0);
    drop(store);

    // There and back.
    let [copied, again] = ["whole", "again"].map(|name| dir.path().join(name));
    convert(&path, &copied, Form::Whole).unwrap();
    convert(&path, &again, Form::Patches(Limits::default())).unwrap();
    for path in [&path, &copied, &again] {
        check_reach(&open(path), &bodies, 0..0);
    }

    let hex = hash.to_hex();
    let file = path.join("blobs").join(&hex[..2]).join(&hex);
    let mut bytes = fs::read(&file).unwrap();
    let middle = bytes.len() / 2;
    bytes[middle] ^= 1;
    fs::write(&file, bytes).unwrap();
    check_reach(&open(&path), &bodies, 100..end);
}

#[test]
fn several_writers_name_each_their_own_text() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = open(&path);
    let write = |agent: usize| {
        let [list, state] = ["messages", "body"].map(|id| format!("{agent}/{id}"));
        register(&store, &list, StateStrategy::List);
        register(&store, &state, StateStrategy::PatchFromLog);
        let mut sent = Vec::new();
        (0..100).map(move |n| {
            let new = message(agent * 1_000 + n);
            sent.push(new.clone());
            (list.clone(), new, state.clone(), body(&sent))
        })
    };
    let bodies: Vec<(String, RecordId, Vec<u8>)> = std::thread::scope(|scope| {
        let threads: Vec<_> = (0..4)
            .map(|agent| {
                let (store, turns) = (&store, write(agent));
                scope.spawn(move || {
                    turns
                        .map(|(list, new, state, value)| {
                            store.update_state(&list, StateOperation::Append(new.into_bytes())).unwrap();
                            let id = store.update_state(&state, StateOperation::Set(value.clone())).unwrap().id;
                            (state, id, value)
                        })
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        threads.into_iter().flat_map(|thread| thread.join().unwrap()).collect()
    });
    // 400 messages of 1 kB, each once, and the first bodies whole.
    assert!(log_len(&path) < 900_000, "{}", log_len(&path));
    drop(store);
    let store = open(&path);
    for (state, id, value) in &bodies {
        assert!(&store.get_state_at_record(state, *id).unwrap() == value, "{state} at {id:?}");
    }
}
