//! A state with the `PatchFromLog` strategy doesn't store again what earlier
//! records brought to the log, and gives back every value.

use chronicle::{
    BranchId, Record, RecordId, RecordInput, StateOperation, StateRegistration, StateStrategy, Store, StoreConfig,
};
use std::fs;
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
        if took < value.len() as u64 {
            (patches, bytes) = (patches + 1, bytes + took);
        }
        changes.push((branches[side], change, value));
        if n == 200 {
            branches.push(store.create_branch("fork", None).unwrap().id);
            sent.push(sent[0].clone());
        }
    }
    assert!(patches > 600, "{patches} patches");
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
}

#[test]
fn damage_to_a_message_reaches_only_the_bodies_that_copy_it() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let mut sent: Vec<String> = (0..30).map(|n| message(1_000_000 + n)).collect();
    let mut bodies = Vec::new();
    let store = open(&path);
    register(&store, "messages", StateStrategy::List);
    register(&store, "body", StateStrategy::PatchFromLog);
    for n in 0..300 {
        sent.push(message(n));
        store.update_state("messages", StateOperation::Append(message(n).into_bytes())).unwrap();
        let value = body(&sent[n..]);
        let before = log_len(&path);
        let id = store.update_state("body", StateOperation::Set(value.clone())).unwrap().id;
        bodies.push((id, log_len(&path) - before > value.len() as u64, value));
    }
    store.sync().unwrap();
    let log = path.join("records.log");
    let mut bytes = fs::read(&log).unwrap();
    let hit = message(100).into_bytes();
    let found: Vec<usize> = (0..bytes.len()).filter(|&at| bytes[at..].starts_with(&hit)).collect();
    let whole = bodies.iter().skip(1).position(|(_, whole, _)| *whole).unwrap() + 1;
    assert!(whole > 131, "setup: a whole one at {whole}, while bodies still have the message");
    assert_eq!(found.len(), 1, "the message is in the log once");
    bytes[found[0] + 500] ^= 1;
    fs::write(&log, bytes).unwrap();

    for (n, (id, _, value)) in bodies.iter().enumerate() {
        let read = store.get_state_at_record("body", *id);
        if (100..whole).contains(&n) {
            let error = read.unwrap_err().to_string();
            assert!(error.contains(&format!("the patch in record {} takes bytes from record ", bodies[100].0)), "{error}");
        } else {
            assert!(&read.unwrap() == value, "body {n}");
        }
    }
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
