//! Copies of a made-up store, taken file by file while another thread writes to it: does every copy open, with nothing missing?
//! Once with `branches.bin` and `state.bin` copied again if `branches.bin` changed meanwhile, and once without that.
use chronicle::{FieldIndexKind, StateOperation, StateRegistration, StateStrategy, Store, StoreConfig};
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::SeqCst};
use std::sync::Arc;
use std::time::Duration;

const COPIES: u64 = 400;

fn config(path: &Path) -> StoreConfig {
    StoreConfig { path: path.to_path_buf(), blob_cache_size: 10, create_if_missing: true }
}

struct Dice(u64);
impl Dice {
    fn below(&mut self, n: u64) -> u64 {
        self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (self.0 >> 33) % n
    }
}

/// The bytes are compared, not the file's number: Linux gives a freed number out again.
fn copy(from: &Path, to: &Path, again: bool) -> u64 {
    fs::create_dir_all(to.join("blobs")).unwrap();
    let mut tries = 0;
    loop {
        tries += 1;
        let branches = fs::read(from.join("branches.bin")).unwrap();
        fs::write(to.join("branches.bin"), &branches).unwrap();
        std::thread::sleep(Duration::from_micros(300));
        fs::copy(from.join("state.bin"), to.join("state.bin")).unwrap();
        if !again || tries == 10 || fs::read(from.join("branches.bin")).unwrap() == branches {
            break;
        }
    }
    for file in ["state-indexes.bin", "MANIFEST", "records.log"] {
        if from.join(file).exists() {
            fs::copy(from.join(file), to.join(file)).unwrap();
        }
    }
    tries
}

fn write(store: &Store, stop: &AtomicBool, written: &AtomicU64) {
    let add = |text: String| {
        store.update_state("list", StateOperation::Append(text.into_bytes())).unwrap();
    };
    let mut dice = Dice(7);
    let (mut items, mut made) = (0, 0);
    let mut sides = Vec::new();
    while !stop.load(SeqCst) {
        match dice.below(10) {
            0 => {
                made += 1;
                let name = format!("side {made}");
                store.create_branch(&name, None).unwrap();
                sides.push(name);
            }
            1 if !sides.is_empty() => {
                let name = sides.remove(0);
                store.switch_branch(&name).unwrap();
                add("\"on a side\"".to_string());
                store.switch_branch("main").unwrap();
                store.delete_branch(&name).unwrap();
                store.sync().unwrap();
            }
            _ => {
                add(items.to_string());
                items += 1;
                written.store(items, SeqCst);
            }
        }
        if dice.below(2) == 0 {
            store.sync().unwrap();
        }
        std::thread::sleep(Duration::from_micros(dice.below(1500)));
    }
}

fn main() {
    let mut failed = false;
    for again in [false, true] {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("store");
        let store = Arc::new(Store::create(config(&path)).unwrap());
        let strategy = StateStrategy::AppendLog { delta_snapshot_every: 10, full_snapshot_every: 3 };
        store.register_state(StateRegistration { id: "list".into(), strategy, initial_value: None }).unwrap();
        store.register_state_field_index("list", "/tag", FieldIndexKind::String).unwrap();
        store.sync().unwrap();
        let main_branch = store.current_branch().id;
        let (stop, written) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicU64::new(0)));
        let writer = {
            let (store, stop, written) = (store.clone(), stop.clone(), written.clone());
            std::thread::spawn(move || write(&store, &stop, &written))
        };
        let (mut refused, mut lacking, mut tries, mut first) = (0, 0, 0, None);
        for n in 0..COPIES {
            let to = dir.path().join(format!("copy {n}"));
            let before = written.load(SeqCst);
            tries += copy(&path, &to, again);
            match Store::open(config(&to)) {
                Err(error) => {
                    refused += 1;
                    first.get_or_insert(error.to_string());
                }
                Ok(opened) => {
                    let list = match opened.get_state_on(main_branch, "list") {
                        Ok(list) => list.map_or("[]".to_string(), |list| String::from_utf8(list).unwrap()),
                        Err(error) => format!("unreadable: {error}"),
                    };
                    let held = list.matches(|c: char| c.is_ascii_digit()).count() as u64;
                    let count = if held == 0 { 0 } else { list.matches(',').count() as u64 + 1 };
                    let whole: Vec<String> = (0..count).map(|item| item.to_string()).collect();
                    if count < before || list != format!("[{}]", whole.join(",")) {
                        lacking += 1;
                    }
                }
            }
            fs::remove_dir_all(&to).unwrap();
        }
        stop.store(true, SeqCst);
        writer.join().unwrap();
        println!(
            "live copies, the two files {}: {COPIES} copies, {tries} tries, {refused} refused, {lacking} open but lack a written item, {} items written; first refusal: {first:?}",
            if again { "copied again if branches.bin changed" } else { "copied once" },
            written.load(SeqCst),
        );
        failed |= again && refused + lacking > 0;
    }
    std::process::exit(failed.into());
}
