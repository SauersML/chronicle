//! How opening, reading a list's end and saving grow with a store's age.
//! `make DIR RECORDS STATES BRANCHES ITEMS [list]`, then `open DIR` in a new process.
use chronicle::types::{RecordInput, StateOperation, StateRegistration, StateStrategy};
use chronicle::{Store, StoreConfig};
use std::path::PathBuf;
use std::time::Instant;

fn memory(field: &str) -> u64 {
    let status = std::fs::read_to_string("/proc/self/status").unwrap();
    let line = status.lines().find(|line| line.starts_with(field)).unwrap();
    line.split_whitespace().nth(1).unwrap().parse::<u64>().unwrap() / 1024
}

const FILES: [&str; 7] =
    ["records.log", "records.idx", "records.rows", "state.bin", "state.journal", "branches.bin", "state-indexes.bin"];

/// Each file's identity and size.
fn files(path: &std::path::Path) -> Vec<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    FILES.iter().map(|name| std::fs::metadata(path.join(name)).map_or((0, 0), |m| (m.ino(), m.len()))).collect()
}

/// What was written between two looks: a new file whole, an old one's growth.
fn written(before: &[(u64, u64)], after: &[(u64, u64)]) -> String {
    let parts = FILES.iter().zip(before.iter().zip(after)).filter_map(|(name, (before, after))| {
        let bytes = if before.0 == after.0 { after.1 - before.1.min(after.1) } else { after.1 };
        (bytes > 0).then(|| format!("{name} {bytes} B"))
    });
    parts.collect::<Vec<_>>().join(", ")
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let path = PathBuf::from(&args[2]);
    let config = StoreConfig { path: path.clone(), blob_cache_size: 16, create_if_missing: true };
    if args[1] == "make" {
        let n: Vec<usize> = args[3..7].iter().map(|n| n.parse().unwrap()).collect();
        let store = Store::create(config).unwrap();
        let strategy = if args.get(7).is_some_and(|kind| kind == "list") {
            StateStrategy::List
        } else {
            StateStrategy::AppendLog { delta_snapshot_every: 100, full_snapshot_every: 20 }
        };
        store.register_state(StateRegistration { id: "list".into(), strategy, initial_value: None }).unwrap();
        for i in 0..n[3] {
            let item = format!("{{\"id\":{i},\"text\":\"{}\"}}", "made up ".repeat(35));
            store.update_state("list", StateOperation::Append(item.into_bytes())).unwrap();
        }
        for i in 0..n[1] {
            let id = format!("agents/made-up-{:06}/part-{}", i / 8, i % 8);
            store.update_state(&id, StateOperation::Set(b"{\"value\":1}".to_vec())).unwrap();
        }
        for b in 1..n[2] {
            store.create_branch(&format!("branch-{b}"), None).unwrap();
        }
        for i in 0..n[0] {
            store.append(RecordInput::raw("event", format!("{{\"event\":{i}}}").into_bytes())).unwrap();
            if i % 200_000 == 199_999 {
                store.sync().unwrap();
            }
        }
        store.checkpoint().unwrap();
        println!("made: records {} states {} branches {} items {}", n[0], n[1], n[2], n[3]);
        return;
    }
    let size = |name: &str| std::fs::metadata(path.join(name)).map_or(0, |m| m.len());
    let sizes: Vec<String> = FILES.iter().map(|name| format!("{name} {:.1} MB", size(name) as f64 / 1e6)).collect();
    println!("  {}", sizes.join(", "));
    let t = Instant::now();
    let store = Store::open(config).unwrap();
    println!("  open {:.0} ms, memory {} MB (highest {})", t.elapsed().as_secs_f64() * 1e3, memory("VmRSS"), memory("VmHWM"));
    let t = Instant::now();
    let tail = store.get_state_tail("list", 200).unwrap().map_or(0, |tail| tail.len());
    println!("  newest 200 items ({tail} B) {:.0} ms, memory {} MB (highest {})", t.elapsed().as_secs_f64() * 1e3, memory("VmRSS"), memory("VmHWM"));
    let some = chronicle::StateSelection { state_ids: vec!["list".into()], state_prefixes: vec![] };
    for round in 1..=2 {
        let change = |what: &str, change: &dyn Fn()| {
            let before = files(&path);
            let t = Instant::now();
            change();
            println!("  {what} ({round}) {:.0} ms: {}", t.elapsed().as_secs_f64() * 1e3, written(&before, &files(&path)));
        };
        change("one change and a save", &|| {
            let value = format!("{{\"value\":{round}}}").into_bytes();
            store.update_state("agents/made-up-000000/part-0", StateOperation::Set(value)).unwrap();
            store.checkpoint().unwrap();
        });
        change("a sync with nothing new", &|| store.sync().unwrap());
        change("a branch with one state", &|| drop(store.create_branch_with_states(&format!("small-{round}"), None, &some).unwrap()));
        change("a branch with all states", &|| drop(store.create_branch(&format!("one-more-{round}"), None).unwrap()));
        change("onto another branch", &|| drop(store.switch_branch(&format!("small-{round}")).unwrap()));
        store.switch_branch("main").unwrap();
    }
}
