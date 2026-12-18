//! A state with the `PatchFromLog` strategy doesn't store again what earlier
//! records brought to the log, and gives back every value.

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use chronicle::convert::{convert, named_blobs, Form, Limits};
use chronicle::{
    BranchId, Hash, Record, RecordId, RecordInput, StateOperation, StateRegistration, StateStrategy, Store, StoreConfig,
};
use std::collections::HashMap;
use std::fs;
use std::ops::Range;
use std::path::{Path, PathBuf};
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
            let why = ["which can't be read", "which isn't stored"];
            assert!(error.contains("takes bytes from ") && why.iter().any(|why| error.contains(why)), "body {n}: {error}");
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
/// named by its own record, so damage to the first of them ends where it leaves.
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
    assert!(alone(&bodies).iter().all(|n| bodies[*n].took < 14_000), "none has the 10 kB again");

    store.sync().unwrap();
    damage(&path, &share("the first"));
    damage(&path, &note(101));
    check_reach(&store, &bodies, 100..150);
}

/// Bodies 100 to 129 have a text of the log between two others. Each begins and
/// ends unlike the others, so none of it stays. A branch can be made at each
/// body, also where that can't be read, and goes on from there.
#[test]
fn damage_to_a_text_that_has_left_reaches_no_later_body_and_no_branch() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = store_of_bodies(&path);
    let text = |sign: char, n: usize| format!("{sign}{}{sign}", &message(n)[80..1_000]);
    let mut bodies = Vec::new();
    for n in 0..200 {
        if n == 100 {
            store.append(RecordInput::raw("message", text('b', 0).into_bytes())).unwrap();
        }
        let middle = if (100..130).contains(&n) { text('b', 0) } else { String::new() };
        let value = [text('a', 1 + n / 50), middle, text('c', 11 + n / 50)].concat();
        bodies.push(store_body(&store, &path, value.into_bytes()));
    }
    store.sync().unwrap();
    damage(&path, &text('b', 0));
    check_reach(&store, &bodies, 100..130);

    let main = store.current_branch();
    for n in [50, 110, 150] {
        let at = store.get_record(bodies[n].id).unwrap().unwrap().sequence;
        let branch = store.create_branch_at(&format!("at {n}"), &main.name, at).unwrap();
        assert_eq!(store.get_state_on(branch.id, "body").is_ok(), n != 110);
        store.update_state_on(branch.id, "body", StateOperation::Set(bodies[199].value.clone())).unwrap();
        assert!(store.get_state_on(branch.id, "body").unwrap().as_ref() == Some(&bodies[199].value));
    }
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

/// The bytes of an image. All begin alike, as those that one program makes, and
/// after 600 bytes each is like no other.
fn image(seed: u32) -> Vec<u8> {
    let mixed = |i: u32| (i + if i < 600 { 0 } else { seed * 1_000_003 }).wrapping_mul(0x9E37_79B1);
    (0..30_000).map(|i| ((mixed(i) ^ (mixed(i) >> 15)).wrapping_mul(0x85EB_CA77) >> 24) as u8).collect()
}

fn block(content: &[u8]) -> String {
    format!(r#"{{"type":"image","source":{{"type":"base64","data":"{}"}}}}"#, STANDARD.encode(content))
}

fn blob_file(store: &Path, hash: &Hash) -> PathBuf {
    let hex = hash.to_hex();
    store.join("blobs").join(&hex[..2]).join(&hex)
}

/// Bodies 100 to 399 have an image that the store has as a blob, and bodies 110
/// to 119 one that it doesn't have.
#[test]
fn an_image_is_named_where_the_store_has_it_as_a_blob() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = store_of_bodies(&path);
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
    check_reach(&store, &bodies, 0..0);
    drop(store);

    // There and back.
    let [copied, again, back, away] = ["whole", "again", "back", "away"].map(|name| dir.path().join(name));
    convert(&path, &copied, Form::Whole).unwrap();
    convert(&path, &again, Form::Patches(Limits::default())).unwrap();
    convert(&again, &back, Form::Whole).unwrap();
    // Each copy has all it needs once the store that it was made from is gone.
    fs::rename(&path, &away).unwrap();
    for path in [&copied, &again] {
        check_every(&open(path), &bodies);
    }
    fs::rename(&again, dir.path().join("again away")).unwrap();
    check_every(&open(&back), &bodies);

    // A run that stopped may have left another file for a blob.
    let mut bytes = fs::read(blob_file(&away, &hash)).unwrap();
    let middle = bytes.len() / 2;
    bytes[middle] ^= 1;
    let stopped = dir.path().join("stopped");
    fs::create_dir_all(blob_file(&stopped, &hash).parent().unwrap()).unwrap();
    fs::write(blob_file(&stopped, &hash), &bytes).unwrap();
    convert(&away, &stopped, Form::Patches(Limits::default())).unwrap();
    check_every(&open(&stopped), &bodies);

    fs::write(blob_file(&away, &hash), bytes).unwrap();
    check_reach(&open(&away), &bodies, 100..400);
}

/// The second of three images takes the first one's place in body 300. It begins
/// like it, or is its beginning, as that of a file that grew. The first one's
/// file is lost while the store is closed. The store opens and takes new
/// bodies, a branch starts even at a body that can't be read, and every body
/// without the image reads. Its file or the same image, back in the store, is
/// all that the others and a copy need.
#[test]
fn a_lost_image_is_lost_only_to_the_bodies_that_have_it() {
    lose_the_first_of([1, 2, 3].map(image));
    lose_the_first_of([image(1), image(1)[..15_000].to_vec(), image(3)]);
}

fn lose_the_first_of(images: [Vec<u8>; 3]) {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = store_of_bodies(&path);
    let [hash, ..] = images.each_ref().map(|content| store.store_blob(content, "image/png").unwrap());
    let shown = [50..300, 100..450, 200..600];
    let write = |store: &Store, turns: Range<usize>, bodies: &mut Vec<Body>| {
        for n in turns {
            store.update_state("messages", StateOperation::Append(message(n).into_bytes())).unwrap();
            let shown = images.iter().zip(&shown).filter(|(_, shown)| shown.contains(&n));
            let mut messages: Vec<String> = shown.map(|(content, _)| block(content)).collect();
            messages.extend((n.saturating_sub(20)..n + 1).map(message));
            bodies.push(store_body(store, &path, body(&messages)));
        }
    };
    let mut bodies = Vec::new();
    write(&store, 0..400, &mut bodies);
    drop(store);
    let (file, aside) = (blob_file(&path, &hash), dir.path().join("aside"));
    fs::rename(&file, &aside).unwrap();

    let store = open(&path);
    write(&store, 400..600, &mut bodies);
    for (n, body) in bodies.iter().enumerate() {
        match store.get_state_at_record("body", body.id) {
            Ok(value) => assert!(!shown[0].contains(&n) && value == body.value, "body {n}"),
            Err(error) => assert!(shown[0].contains(&n) && error.to_string().contains(&hash.to_hex()), "body {n}: {error}"),
        }
    }
    let at = store.get_record(bodies[60].id).unwrap().unwrap().sequence;
    let branch = store.create_branch_at("back", &store.current_branch().name, at).unwrap();
    // It has the lost image, and so it's stored as text.
    store.update_state_on(branch.id, "body", StateOperation::Set(bodies[60].value.clone())).unwrap();
    assert!(store.get_state_on(branch.id, "body").unwrap().as_ref() == Some(&bodies[60].value));
    assert_eq!(named_blobs(&path).unwrap(), (3, vec![hash]));

    let copies = |after: &str| {
        for (name, form) in [("whole", Form::Whole), ("again", Form::Patches(Limits::default()))] {
            let copy = dir.path().join(format!("{name} {after}"));
            convert(&path, &copy, form).unwrap();
            check_every(&open(&copy), &bodies);
        }
    };
    fs::rename(&aside, &file).unwrap();
    check_every(&store, &bodies);
    drop(store);
    copies("with the file back");

    fs::rename(&file, &aside).unwrap();
    let store = open(&path);
    assert!(store.get_state_at_record("body", bodies[60].id).is_err());
    assert_eq!(store.store_blob(&images[0], "image/png").unwrap(), hash);
    check_every(&store, &bodies);
    assert_eq!(named_blobs(&path).unwrap(), (3, vec![]));
    drop(store);
    copies("with the image stored again");
}

/// The first image leaves with body 150, for its own first 18,000 bytes, which
/// the store gets as a blob only before body 200.
#[test]
fn an_image_stored_after_its_first_body_is_named_from_the_next_that_copies_nothing() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = store_of_bodies(&path);
    let long = image(1);
    let short = &long[..18_000];
    let hash = store.store_blob(&long, "image/png").unwrap();
    let mut bodies = Vec::new();
    for n in 0..400 {
        if n == 200 {
            store.store_blob(short, "image/png").unwrap();
        }
        store.update_state("messages", StateOperation::Append(message(n).into_bytes())).unwrap();
        let mut messages: Vec<String> = (n >= 50).then(|| block(if n < 150 { &long[..] } else { short })).into_iter().collect();
        messages.extend((n.saturating_sub(20)..n + 1).map(message));
        bodies.push(store_body(&store, &path, body(&messages)));
    }
    drop(store);
    let end = *alone(&bodies).iter().find(|n| **n > 200).unwrap();
    assert!(bodies[end].took < 12_000, "body {end} names the image");
    fs::remove_file(blob_file(&path, &hash)).unwrap();
    check_reach(&open(&path), &bodies, 50..end);
}

/// While the store is open, which has read both, one image's file goes and
/// another's is damaged. That is noticed at the next body that copies nothing:
/// it has them as text.
#[test]
fn an_image_lost_while_the_store_is_open_is_not_named_again() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = store_of_bodies(&path);
    let images = [image(1), image(2)];
    let hashes = images.each_ref().map(|content| store.store_blob(content, "image/png").unwrap());
    let mut bodies = Vec::new();
    for n in 0..600 {
        if n == 100 {
            for hash in &hashes {
                assert_eq!(store.get_blob(hash).unwrap().unwrap().content.len(), 30_000);
            }
            fs::remove_file(blob_file(&path, &hashes[0])).unwrap();
            let mut bytes = fs::read(blob_file(&path, &hashes[1])).unwrap();
            bytes[9_000] ^= 1;
            fs::write(blob_file(&path, &hashes[1]), bytes).unwrap();
        }
        store.update_state("messages", StateOperation::Append(message(n).into_bytes())).unwrap();
        let mut messages: Vec<String> = images.iter().filter(|_| n >= 50).map(|content| block(content)).collect();
        messages.extend((n.saturating_sub(20)..n + 1).map(message));
        bodies.push(store_body(&store, &path, body(&messages)));
    }
    drop(store);
    let end = *alone(&bodies).iter().find(|n| **n > 100).unwrap();
    assert!(bodies[end].took > 80_000, "body {end} has the images as text");
    check_reach(&open(&path), &bodies, 50..end);

    // A copy names both, and goes on once they're stored again.
    let copies = [("whole", Form::Whole), ("again", Form::Patches(Limits::default()))];
    for (name, form) in copies {
        let error = convert(&path, &dir.path().join(name), form).unwrap_err().to_string();
        assert!(hashes.iter().all(|hash| error.contains(&hash.to_hex())), "{error}");
    }
    let store = open(&path);
    for content in &images {
        store.store_blob(content, "image/png").unwrap();
    }
    drop(store);
    for (name, form) in copies {
        convert(&path, &dir.path().join(name), form).unwrap();
        check_every(&open(&dir.path().join(name)), &bodies);
    }
}

fn check_every(store: &Store, bodies: &[Body]) {
    for (n, body) in bodies.iter().enumerate() {
        assert!(store.get_state_at_record("body", body.id).unwrap() == body.value, "body {n}");
    }
}

/// Made-up numbers, for each seed the same.
struct Dice(u64);

impl Dice {
    fn roll(&mut self, sides: usize) -> usize {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mixed = (self.0 ^ (self.0 >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        let mixed = (mixed ^ (mixed >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        ((mixed ^ (mixed >> 31)) % sides as u64) as usize
    }

    fn bytes(&mut self, len: usize) -> Vec<u8> {
        (0..len).map(|_| self.roll(256) as u8).collect()
    }
}

/// Ten images, each with those that it's made of. It may be the start or the end
/// of another, begin like it, go on after it, differ from it only in the middle,
/// or be two in one.
fn related_images(dice: &mut Dice) -> Vec<(Vec<u8>, Vec<usize>)> {
    let mut images: Vec<(Vec<u8>, Vec<usize>)> = Vec::new();
    while images.len() < 10 {
        let len = 3 * (300 + dice.roll(400)) + [0, 0, 0, 0, 1, 2][dice.roll(6)];
        let fresh = dice.bytes(len);
        let made = if images.len() < 2 {
            (fresh, vec![])
        } else {
            let (one, two) = (dice.roll(images.len()), dice.roll(images.len()));
            let first = &images[one].0;
            // Base64 goes by three bytes, and the shortest that is looked up has 768.
            let more = first.len() / 3 - 255;
            match dice.roll(7) {
                0 => (fresh, vec![]),
                1 => (first[..3 * (256 + dice.roll(more))].to_vec(), vec![one]),
                2 => (first[3 * dice.roll(more)..].to_vec(), vec![one]),
                3 => ([&first[..600], &fresh].concat(), vec![one]),
                4 => ([&first[..], &fresh].concat(), vec![one]),
                5 => ([&first[..600], &fresh[..30], &first[600 + 30 * dice.roll(2)..]].concat(), vec![one]),
                _ if one == two => continue,
                _ => ([&first[..], &images[two].0].concat(), vec![one, two]),
            }
        };
        if images.iter().all(|(content, _)| *content != made.0) {
            images.push(made);
        }
    }
    images
}

/// How a body has an image.
#[derive(Clone, Copy, PartialEq)]
enum Held {
    /// By the name of its blob.
    Named,
    /// By the name of its blob or of the message that has its text.
    Own,
    /// As text of its own.
    Text,
    /// The store didn't have it as a blob yet when a body took it over from the
    /// one before, maybe out of another image, whose blob it then needs. Ends
    /// with the next body that copies nothing.
    Unsure,
}

/// How each body has the images it shows. `starts` are the bodies that copy
/// nothing, `stored` says before which body the store got each image, and `told`
/// has each body with an image that is new in it and that a message brought as
/// text.
fn held(shown: &[Vec<usize>], starts: &[usize], stored: &[Option<usize>], told: &[(usize, usize)]) -> Vec<HashMap<usize, Held>> {
    let mut last: HashMap<usize, Held> = HashMap::new();
    let mut all = Vec::new();
    for (n, images) in shown.iter().enumerate() {
        let same = n > 0 && shown[n - 1] == *images;
        // A message that comes may have the text of others too, as a part of its own.
        let message = told.iter().any(|(at, _)| *at == n);
        let now = images.iter().map(|image| {
            let is_blob = stored[*image].is_some_and(|before| before <= n);
            let held = match last.get(image) {
                Some(Held::Named) if !message => Held::Named,
                Some(Held::Named | Held::Own) => Held::Own,
                None if told.contains(&(n, *image)) => if is_blob { Held::Own } else { Held::Text },
                _ if starts.contains(&n) && !is_blob => Held::Text,
                _ if starts.contains(&n) => if told.is_empty() { Held::Named } else { Held::Own },
                None if is_blob => if message { Held::Own } else { Held::Named },
                Some(Held::Text) if same && !is_blob => Held::Text,
                _ => Held::Unsure,
            };
            (*image, held)
        });
        last = now.collect();
        all.push(last.clone());
    }
    all
}

/// Images come, go, come back and take each other's place, and in every fourth
/// history messages bring most of them as text. Then each one's blob is lost
/// once: the bodies that show the image name it in their error, and every other
/// one reads. Where one doesn't, for text that it borrowed, the error, the
/// listing and the converter name the blob too. New bodies are stored without a
/// blob that the newest one needs. What a body shows is what the test wrote
/// into it.
#[test]
fn a_body_needs_the_blobs_of_its_images_and_no_others() {
    // Each part of how images are named is needed in one of these. In the first
    // two, every body is read.
    const HISTORIES: [(u64, bool); 6] = [(2, true), (3, true), (0, false), (9, false), (27, false), (36, false)];
    let sure: usize = std::thread::scope(|scope| {
        let all = HISTORIES.map(|(seed, every)| scope.spawn(move || lose_each_image(seed, every)));
        all.map(|one| one.join().unwrap()).iter().sum()
    });
    assert!(sure > HISTORIES.len() * 200 / 3, "only {sure} bodies surely need a blob, and no other");
}

/// How many bodies name a blob and have no image of which it isn't sure.
fn lose_each_image(seed: u64, every: bool) -> usize {
    let mut dice = Dice(seed);
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let mut store = store_of_bodies(&path);
    let images = related_images(&mut dice);
    // Those with the same number have a piece in common, or one between them does.
    let mut family: Vec<usize> = (0..images.len()).collect();
    for (image, (_, parts)) in images.iter().enumerate() {
        for part in parts {
            let (old, new) = (family[image], family[*part]);
            family.iter_mut().filter(|number| **number == old).for_each(|number| *number = new);
        }
    }
    let when = |dice: &mut Dice| match dice.roll(8) {
        0 => None,
        1 => Some(dice.roll(200)),
        _ => Some(0),
    };
    let stored: Vec<Option<usize>> = images.iter().map(|_| when(&mut dice)).collect();
    let said: Vec<String> = (0..200).map(|_| format!(r#"{{"role":"user","content":"{}"}}"#, STANDARD.encode(dice.bytes(150)))).collect();
    let request = |shown: &[usize], said: &[String]| {
        let mut messages: Vec<String> = shown.iter().map(|image| block(&images[*image].0)).collect();
        messages.extend_from_slice(said);
        format!(r#"{{"system":"{}","messages":[{}]}}"#, "Be kind. ".repeat(100), messages.join(",")).into_bytes()
    };

    let (mut bodies, mut shown, mut starts) = (Vec::new(), Vec::<Vec<usize>>::new(), Vec::new());
    let (mut told, mut now) = (Vec::new(), Vec::<usize>::new());
    // One whose parts are shown first.
    let mut next = None;
    for n in 0..200 {
        if n > 0 && dice.roll(50) == 0 {
            drop(store);
            store = open(&path);
        }
        for ((content, _), before) in images.iter().zip(&stored) {
            if *before == Some(n) {
                store.store_blob(content, "image/png").unwrap();
            }
        }
        if n > 0 && dice.roll(6) == 0 {
            if dice.roll(4) == 0 && !now.is_empty() {
                let one = dice.roll(now.len());
                if dice.roll(3) == 0 {
                    now.insert(dice.roll(now.len() + 1), now[one]);
                } else {
                    now.remove(one);
                }
            } else {
                let new = next.take().unwrap_or_else(|| dice.roll(images.len()));
                let parts = &images[new].1;
                let ready = parts.iter().all(|part| now.contains(part));
                let place = now.iter().position(|image| parts.contains(image)).unwrap_or(dice.roll(now.len() + 1));
                now.retain(|image| *image != new && !parts.contains(image));
                let come = if ready { vec![new] } else { parts.clone() };
                next = (!ready).then_some(new);
                let place = place.min(now.len());
                now.splice(place..place, come);
            }
            now.truncate(4);
        }
        let new = now.iter().filter(|image| shown.last().is_some_and(|last| !last.contains(image)));
        for image in new.filter(|_| seed % 4 == 3 && dice.roll(4) > 0) {
            store.update_state("messages", StateOperation::Append(block(&images[*image].0).into_bytes())).unwrap();
            told.push((n, *image));
        }
        store.update_state("messages", StateOperation::Append(said[n].clone().into_bytes())).unwrap();
        let body = store_body(&store, &path, request(&now, &said[n.saturating_sub(4)..n + 1]));
        let log = fs::read(path.join("records.log")).unwrap();
        let start = br#"{"system":"#;
        if log[log.len() - body.took as usize..].windows(start.len()).any(|part| part == start) {
            starts.push(n);
        }
        bodies.push(body);
        shown.push(now.clone());
    }

    let has = held(&shown, &starts, &stored, &told);
    // Until something changes, a body has its images as the one before. So
    // without `every`, only the first and the last of such a run are read.
    let changes = |n: usize| n == 0 || n == 200 || starts.contains(&n) || shown[n] != shown[n - 1] || has[n] != has[n - 1];
    let read: Vec<usize> = (0..200).filter(|n| every || changes(*n) || changes(n + 1)).collect();
    let check = |path: &Path, live: Option<&Store>, place: &str| {
        for (image, (content, _)) in images.iter().enumerate().filter(|(image, _)| stored[*image].is_some()) {
            let hash = Hash::from_bytes(content);
            let (file, aside) = (blob_file(path, &hash), dir.path().join("aside"));
            fs::rename(&file, &aside).unwrap();
            let opened = live.is_none().then(|| open(path));
            let store = live.or(opened.as_ref()).unwrap();
            let mut lost = Vec::new();
            for &n in &read {
                let body: &Body = &bodies[n];
                let what = format!("history {seed}, {place}, without image {image}, body {n} with {:?}", shown[n]);
                let held = has[n].get(&image);
                let borrows = has[n].iter().any(|(other, held)| *held == Held::Unsure && family[*other] == family[image]);
                match store.get_state_at_record("body", body.id) {
                    Ok(value) => {
                        assert!(value == body.value, "{what} reads otherwise");
                        assert!(held != Some(&Held::Named), "{what} reads");
                    }
                    Err(error) => {
                        assert!(matches!(held, Some(Held::Named | Held::Own)) || borrows, "{what}: {error}");
                        assert!(error.to_string().contains(&hash.to_hex()), "{what}: {error}");
                        lost = vec![hash];
                    }
                }
            }
            drop(opened);
            assert_eq!(named_blobs(path).unwrap().1, lost, "history {seed}, {place}, image {image}");
            // A copy takes long, so of three images only one, and in one form.
            if live.is_none() && (image + seed as usize) % 3 == 0 {
                let form = if image % 2 == 0 { Form::Whole } else { Form::Patches(Limits::default()) };
                match convert(path, &dir.path().join(format!("{place} without {image}")), form) {
                    Ok(_) => assert!(lost.is_empty(), "history {seed}, {place}: converts without image {image}"),
                    Err(error) => assert!(!lost.is_empty() && error.to_string().contains(&hash.to_hex()), "history {seed}, {place}: {error}"),
                }
            }
            fs::rename(&aside, &file).unwrap();
        }
    };
    check(&path, Some(&store), "in the open store");
    drop(store);
    check(&path, None, "after a restart");

    let [again, whole, back] = ["again", "whole", "back"].map(|name| dir.path().join(name));
    convert(&path, &again, Form::Patches(Limits::default())).unwrap();
    check(&again, None, "in a copy");

    let kept: Vec<usize> = (0..images.len()).filter(|image| stored[*image] == Some(0)).collect();
    let lost = *kept.iter().find(|image| shown[199].contains(image)).unwrap_or(&kept[0]);
    fs::remove_file(blob_file(&again, &Hash::from_bytes(&images[lost].0))).unwrap();
    let store = open(&again);
    let shows = |n: usize| Some(kept[n / 2 % kept.len()]).filter(|image| *image != lost);
    let later: Vec<Body> = (0..20).map(|n| store_body(&store, &again, request(shows(n).as_slice(), &said[n..n + 5]))).collect();
    drop(store);
    check_every(&open(&again), &later);

    // There and back, a value has its images as text and needs no blob.
    convert(&path, &whole, Form::Whole).unwrap();
    convert(&whole, &back, Form::Patches(Limits::default())).unwrap();
    for path in [&whole, &back] {
        fs::rename(path.join("blobs"), path.with_extension("blobs")).unwrap();
        check_every(&open(path), &bodies);
    }
    let has_one = |n: usize, how: Held| has[n].values().any(|held| *held == how);
    (0..200).filter(|n| has_one(*n, Held::Named) && !has_one(*n, Held::Unsure)).count()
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
