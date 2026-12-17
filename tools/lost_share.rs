//! Made-up stores whose log lost saved records: how many does the open refuse, and how many open without them?
//! Run once with each build. The last line sums up every single decision, so two builds can be compared.
use chronicle::{RecordInput, StateOperation, StateRegistration, StateStrategy, Store, StoreConfig};
use std::path::Path;

const STORES: u64 = 300;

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

/// What the open says to a copy made while branches come, change a state and, with `deletes`, go again.
fn copied(order: [&str; 3], deletes: bool) -> String {
    let dir = tempfile::TempDir::new().unwrap();
    let (path, copy) = (dir.path().join("store"), dir.path().join("copy"));
    std::fs::create_dir_all(copy.join("blobs")).unwrap();
    let store = Store::create(config(&path)).unwrap();
    let mode = StateRegistration { id: "mode".into(), strategy: StateStrategy::Snapshot, initial_value: None };
    store.register_state(mode).unwrap();
    let set = |to: &str| store.update_state("mode", StateOperation::Set(to.as_bytes().to_vec())).unwrap();
    set("main");
    std::fs::copy(path.join("MANIFEST"), copy.join("MANIFEST")).unwrap();
    for (step, file) in order.iter().enumerate() {
        let branch = format!("branch {step}");
        store.create_branch(&branch, None).unwrap();
        store.switch_branch(&branch).unwrap();
        set(&branch);
        store.switch_branch("main").unwrap();
        if deletes && step > 0 {
            store.delete_branch(&format!("branch {}", step - 1)).unwrap();
        }
        store.sync().unwrap();
        store.sync().unwrap();
        std::fs::copy(path.join(file), copy.join(file)).unwrap();
    }
    match Store::open(config(&copy)) {
        Err(error) => format!("refused: {error}").replace(&*copy.to_string_lossy(), "copy"),
        Ok(opened) => {
            let read = |branch: chronicle::Branch| {
                let value = match opened.get_state_on(branch.id, "mode") {
                    Ok(Some(value)) => String::from_utf8(value).unwrap(),
                    Ok(None) => "nothing".to_string(),
                    Err(error) => format!("unreadable, {error}"),
                };
                format!("{}={value}", branch.name)
            };
            let mut all: Vec<_> = opened.list_branches().into_iter().map(read).collect();
            all.sort();
            format!("opens, {}", all.join(", "))
        }
    }
}

fn main() {
    let mut decisions = 0xcbf29ce484222325u64;
    println!("state changes | loss                  | refused | opens without them | opens, lacks nothing");
    for share in [0, 10, 50, 90, 100] {
        for loss in ["last record torn", "since the last sync", "torn, never promised"] {
            let mut counts = [0; 3];
            for seed in 0..STORES {
                let mut dice = Dice(seed * 1000 + share);
                let dir = tempfile::TempDir::new().unwrap();
                let (path, copy) = (dir.path().join("store"), dir.path().join("copy"));
                let store = Store::create(config(&path)).unwrap();
                let strategy = StateStrategy::AppendLog { delta_snapshot_every: 10, full_snapshot_every: 3 };
                store.register_state(StateRegistration { id: "list".into(), strategy, initial_value: None }).unwrap();
                let log_len = || std::fs::metadata(path.join("records.log")).unwrap().len();
                let mut write = |dice: &mut Dice| {
                    let begins = log_len();
                    if dice.below(100) < share {
                        store.update_state("list", StateOperation::Append(b"\"an item\"".to_vec())).unwrap();
                    } else {
                        store.append(RecordInput::raw("message", vec![b'x'; 20 + dice.below(200) as usize])).unwrap();
                    }
                    begins
                };
                let (mut last, mut synced) = (0, 0);
                for _ in 0..3 {
                    synced = log_len();
                    for _ in 0..1 + dice.below(12) {
                        last = write(&mut dice);
                    }
                    store.sync().unwrap();
                }
                let mut promised = store.current_branch().head;
                let cut = match loss {
                    "last record torn" => last + 1 + dice.below(log_len() - last - 1),
                    "since the last sync" => synced + dice.below(log_len() - synced),
                    _ => {
                        let begins = write(&mut dice);
                        begins + 1 + dice.below(log_len() - begins - 1)
                    }
                };
                std::fs::create_dir_all(copy.join("blobs")).unwrap();
                for file in ["MANIFEST", "state.bin", "branches.bin"] {
                    std::fs::copy(path.join(file), copy.join(file)).unwrap();
                }
                let log = std::fs::read(path.join("records.log")).unwrap();
                std::fs::write(copy.join("records.log"), &log[..cut as usize]).unwrap();
                let which = match Store::open(config(&copy)) {
                    Err(_) => 0,
                    Ok(opened) => {
                        promised = promised.max(opened.current_branch().head);
                        if opened.current_branch().head < promised { 1 } else { 2 }
                    }
                };
                counts[which] += 1;
                decisions = (decisions ^ which as u64).wrapping_mul(0x100000001b3);
            }
            println!("{share:>12}% | {loss:<21} | {:>7} | {:>18} | {:>20}", counts[0], counts[1], counts[2]);
        }
    }
    println!("all decisions: {decisions:016x}");
    for order in [["branches.bin", "state.bin", "records.log"], ["state.bin", "branches.bin", "records.log"]] {
        for deletes in [false, true] {
            println!("copied in the order {order:?}, branches made{}: {}", if deletes { " and deleted" } else { "" }, copied(order, deletes));
        }
    }
}
