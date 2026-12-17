//! `losses`: a sync promises a record, then the log loses it. Does the next open refuse, say so, only warn, or say nothing?
//! `time`: what a sync takes in a store of 3,000,000 items, with 14 branches and with 1,000.
use chronicle::{FieldIndexKind, RecordInput, StateOperation, StateRegistration, StateStrategy, Store, StoreConfig};
use std::collections::BTreeMap;
use std::ffi::{c_char, c_long, c_void};
use std::fs;
use std::io::{Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::time::Instant;
use tracing::{field, span, Event, Level, Metadata, Subscriber};

static WARNED: AtomicBool = AtomicBool::new(false);

/// Hears chronicle's warning that a branch's head was ahead of the log.
struct Listener;
#[derive(Default)]
struct Heads(Option<u64>, Option<u64>);

impl field::Visit for Heads {
    fn record_u64(&mut self, name: &field::Field, value: u64) {
        match name.name() {
            "old_head" => self.0 = Some(value),
            "new_head" => self.1 = Some(value),
            _ => {}
        }
    }
    fn record_debug(&mut self, _: &field::Field, _: &dyn std::fmt::Debug) {}
}

impl Subscriber for Listener {
    fn enabled(&self, of: &Metadata<'_>) -> bool {
        *of.level() <= Level::WARN
    }
    fn new_span(&self, _: &span::Attributes<'_>) -> span::Id {
        span::Id::from_u64(1)
    }
    fn record(&self, _: &span::Id, _: &span::Record<'_>) {}
    fn record_follows_from(&self, _: &span::Id, _: &span::Id) {}
    fn enter(&self, _: &span::Id) {}
    fn exit(&self, _: &span::Id) {}
    fn event(&self, event: &Event<'_>) {
        let mut heads = Heads::default();
        event.record(&mut heads);
        if matches!(heads, Heads(Some(old), Some(new)) if new < old) {
            WARNED.store(true, SeqCst);
        }
    }
}

struct Dice(u64);
impl Dice {
    fn below(&mut self, n: u64) -> u64 {
        self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (self.0 >> 33) % n
    }
}

fn config(path: &Path) -> StoreConfig {
    StoreConfig { path: path.to_path_buf(), blob_cache_size: 10, create_if_missing: true }
}

fn made_up_store(path: &Path, items: u64, branches: u64) -> Store {
    let store = Store::create(config(path)).unwrap();
    // A whole copy of a list of millions every 1,000 items would fill the disk.
    let every = if items > 1_000_000 { 10_000 } else { 100 };
    let list = StateStrategy::AppendLog { delta_snapshot_every: every, full_snapshot_every: every / 10 };
    for (id, strategy) in [("mode", StateStrategy::Snapshot), ("items", list)] {
        store.register_state(StateRegistration { id: id.into(), strategy, initial_value: None }).unwrap();
    }
    (1..branches).for_each(|n| drop(store.create_branch(&format!("branch number {n}"), None).unwrap()));
    store.register_state_field_index("items", "/tag", FieldIndexKind::String).unwrap();
    for n in 0..items {
        let item = format!(r#"{{"tag":"tag number {n} of a made-up list"}}"#);
        store.update_state("items", StateOperation::Append(item.into_bytes())).unwrap();
    }
    store.sync().unwrap();
    store
}

fn open_and_listen(path: &Path) -> (&'static str, Option<Store>) {
    WARNED.store(false, SeqCst);
    let Ok(store) = Store::open(config(path)) else {
        return ("refuses", None);
    };
    let how = match format!("{:?}", store.recovery()).contains("missing: Some(") {
        true => "recovery() says so",
        false if WARNED.load(SeqCst) => "only a warning",
        false => "says nothing",
    };
    (how, Some(store))
}

fn losses() {
    tracing::subscriber::set_global_default(Listener).unwrap();
    for items in [10, 40_000] {
        let dir = tempfile::TempDir::new().unwrap();
        let (path, to) = (dir.path().join("store"), dir.path().join("copy"));
        let store = made_up_store(&path, items, 1);
        let size = |name: &str| fs::metadata(path.join(name)).map_or(0, |file| file.len());
        let metadata = size("state.bin") + size("state-indexes.bin");
        assert_eq!(metadata > 1 << 20, items > 10, "setup: {metadata} bytes");
        let mut dice = Dice(7);
        let mut tally: BTreeMap<_, u64> = BTreeMap::new();
        for round in 0..100 {
            let before = size("records.log");
            let bytes = vec![b'x'; 50 + dice.below(20_000) as usize];
            let kind = if dice.below(2) == 0 {
                store.update_state("mode", StateOperation::Set(bytes)).unwrap();
                "state change"
            } else {
                store.append(RecordInput::raw("message", bytes)).unwrap();
                "plain record"
            };
            store.sync().unwrap();
            let promised = store.current_branch().head.0;
            fs::create_dir_all(to.join("blobs")).unwrap();
            for file in ["MANIFEST", "state.bin", "state-indexes.bin", "branches.bin", "records.log"] {
                if path.join(file).exists() {
                    fs::copy(path.join(file), to.join(file)).unwrap();
                }
            }
            // Gone whole, or torn after 20 bytes.
            let log = fs::OpenOptions::new().write(true).open(to.join("records.log")).unwrap();
            log.set_len(before + round % 2 * 20).unwrap();
            let (how, opened) = open_and_listen(&to);
            // What a second open still sees, after one more record, a sync and a close.
            let later = opened.map_or("refuses", |opened| {
                assert!(opened.current_branch().head.0 < promised, "setup: the promised record is gone");
                opened.append(RecordInput::raw("message", vec![b'y'; 500])).unwrap();
                opened.sync().unwrap();
                drop(opened);
                open_and_listen(&to).0
            });
            let names = fs::read_dir(&to).unwrap().map(|entry| entry.unwrap().file_name());
            let kept = names.filter(|name| name.to_string_lossy().contains(".cut-")).count();
            let torn = if round % 2 == 0 { "gone whole" } else { "torn" };
            *tally.entry((kind, torn, how, later, kept)).or_default() += 1;
            fs::remove_dir_all(&to).unwrap();
        }
        for ((kind, torn, how, later, kept), count) in tally {
            println!("LOSS metadata {metadata} bytes, {kind} {torn}: {how}; after the next close: {later}; {kept} cut files: {count}");
        }
    }
}

extern "C" {
    fn dlsym(handle: *mut c_void, name: *const c_char) -> *mut c_void;
}

/// How many fsyncs this process has made, from the library that counts them. It makes them for real only if `real` says so.
fn fsyncs(real: bool) -> i64 {
    if cfg!(target_os = "macos") {
        return 0;
    }
    unsafe {
        let found = dlsym(std::ptr::null_mut(), b"fsyncs_made\0".as_ptr().cast());
        assert!(!found.is_null(), "run with the counting library");
        std::mem::transmute::<*mut c_void, extern "C" fn(c_long) -> c_long>(found)(real.into()) as i64
    }
}

/// The bytes this process has handed to write calls.
fn written() -> u64 {
    let io = fs::read_to_string("/proc/self/io").unwrap_or("wchar: 0".into());
    io.lines().find_map(|line| line.strip_prefix("wchar: ")).unwrap().parse().unwrap()
}

fn median(mut times: Vec<f64>) -> (f64, f64) {
    times.sort_by(f64::total_cmp);
    (times[times.len() / 2], times[times.len() * 9 / 10])
}

fn time() {
    for branches in [14, 1_000] {
        // On the runner's disk; /tmp could be memory elsewhere.
        let dir = tempfile::TempDir::new_in(".").unwrap();
        let path = dir.path().join("store");
        fsyncs(false);
        let items = std::env::var("ITEMS").map_or(3_000_000, |items| items.parse().unwrap());
        let store = made_up_store(&path, items, branches);
        std::process::Command::new("sync").status().unwrap();
        let (before, bytes) = (fsyncs(true), written());
        let mut times = Vec::new();
        let begun = Instant::now();
        for n in 0..200 {
            if begun.elapsed().as_secs() > 30 {
                break;
            }
            store.append(RecordInput::raw("message", vec![b'x'; 500])).unwrap();
            let item = format!(r#"{{"tag":"late tag number {n}"}}"#);
            store.update_state("items", StateOperation::Append(item.into_bytes())).unwrap();
            let start = Instant::now();
            store.sync().unwrap();
            times.push(start.elapsed().as_secs_f64() * 1e3);
        }
        let syncs = times.len();
        let made = (fsyncs(true) - before) as f64 / syncs as f64;
        let bytes = (written() - bytes) / syncs as u64;
        let (middle, slow) = median(times);
        let size = |name: &str| fs::metadata(path.join(name)).map_or(0, |file| file.len());
        println!(
            "TIME {branches} branches: a sync takes {middle:.2} ms, one in ten over {slow:.2} ms; {made:.2} fsyncs and {bytes} bytes each; {syncs} syncs; branches.bin {} bytes, state files {} bytes",
            size("branches.bin"),
            size("state.bin") + size("state-indexes.bin"),
        );
        // What a mark of the log's safe length would add: a few bytes written in place, and one fsync.
        let mut mark = fs::File::create(dir.path().join("mark")).unwrap();
        mark.write_all(&[1; 24]).unwrap();
        mark.sync_all().unwrap();
        let mut times = Vec::new();
        for n in 0..200 {
            let start = Instant::now();
            mark.seek(SeekFrom::Start(0)).unwrap();
            mark.write_all(&[n as u8; 24]).unwrap();
            mark.sync_data().unwrap();
            times.push(start.elapsed().as_secs_f64() * 1e3);
        }
        let (middle, slow) = median(times);
        println!("TIME a mark alone: {middle:.2} ms, one in ten over {slow:.2} ms");
        fsyncs(false);
    }
}

/// A large store left as a kill leaves it: synced, not closed.
fn make(path: &Path) {
    let store = made_up_store(path, 40_000, 3);
    store.update_state("mode", StateOperation::Set(b"the last one".to_vec())).unwrap();
    store.sync().unwrap();
    std::mem::forget(store);
    let file = fs::read(path.join("branches.bin")).unwrap();
    let index = u64::from_le_bytes(file[13..21].try_into().unwrap()) as usize;
    println!("READ made; branches.bin has {} bytes after its index", file.len() - 21 - index);
}

fn read(path: &Path) {
    let store = Store::open(config(path)).unwrap();
    let mode = store.get_state("mode").unwrap().unwrap();
    println!("READ opened; mode is {:?}, head {}", String::from_utf8_lossy(&mode), store.current_branch().head.0);
}

/// One turn of a store that two builds take turns with: it must open and hold what the other one wrote, then it is written on.
/// `how` it ends: closed, killed after a sync, or killed before any sync, which leaves `branches.bin` as it was.
fn turn(path: &Path, how: &str, n: u64) {
    let store = Store::open(config(path)).unwrap();
    let before = if n == 0 { "the last one".to_string() } else { format!("turn {}", n - 1) };
    let mode = store.get_state("mode").unwrap().unwrap();
    assert_eq!(String::from_utf8_lossy(&mode), before, "turn {n}");
    // The first sync after an open saves every file, a second one leaves the large ones.
    for part in ["first half", "whole"] {
        let mode = if part == "whole" { format!("turn {n}") } else { format!("half of turn {n}") };
        store.update_state("mode", StateOperation::Set(mode.into_bytes())).unwrap();
        store.append(RecordInput::raw("message", b"a plain record".to_vec())).unwrap();
        if how != "unsynced" {
            store.sync().unwrap();
        }
    }
    if how == "close" {
        drop(store);
    } else {
        std::mem::forget(store);
    }
    let size = |name: &str| fs::metadata(path.join(name)).unwrap().len();
    assert!(size("state.bin") + size("state-indexes.bin") > 1 << 20, "setup: large state files");
    println!("TURN {n} {how}, {} bytes after the index", after_index(path));
}

fn after_index(path: &Path) -> usize {
    let file = fs::read(path.join("branches.bin")).unwrap();
    file.len() - 21 - u64::from_le_bytes(file[13..21].try_into().unwrap()) as usize
}

/// What an open says about a name that is damaged, which replacing the file in one move should rule out.
fn damaged(path: &Path) {
    let whole = fs::read(path.join("branches.bin")).unwrap();
    let (index, name) = whole.split_at(whole.len() - 16);
    let half = [&name[..8], &[0; 8][..]].concat();
    let other_half = [&[0; 8][..], &name[8..]].concat();
    for (what, name) in [
        ("whole", name),
        ("gone", &[][..]),
        ("cut to 8 bytes", &name[..8]),
        ("cut to 15 bytes", &name[..15]),
        ("all zeros", &[0; 16][..]),
        ("sequence zeros", &half[..]),
        ("branch zeros", &other_half[..]),
        ("all ones", &[255; 16][..]),
    ] {
        fs::write(path.join("branches.bin"), [index, name].concat()).unwrap();
        match Store::open(config(path)) {
            Ok(store) => {
                println!("DAMAGED {what}: opens, {:?}", store.recovery());
                drop(store);
                fs::write(path.join("branches.bin"), &whole).unwrap();
            }
            Err(error) => println!("DAMAGED {what}: refuses: {error}"),
        }
    }
}

fn main() {
    let path = std::env::args().nth(2).unwrap_or_default();
    match std::env::args().nth(1).as_deref() {
        Some("make") => make(Path::new(&path)),
        Some("read") => read(Path::new(&path)),
        Some("damaged") => damaged(Path::new(&path)),
        Some(how @ ("close" | "kill" | "unsynced")) => turn(Path::new(&path), how, std::env::args().nth(3).unwrap().parse().unwrap()),
        Some("losses") => losses(),
        Some("time") => time(),
        _ => panic!("losses or time"),
    }
}
