//! Times an open that replays what earlier syncs left to the log. Made-up data.
//! `build DIR`: 276,000 messages of about 1.7 KB, 14 branches, three fields each.
//! `tail DIR MIX N`: updates, a sync each 50, until N came after the last save, then exits without a drop.
//! `steady DIR MIX N EVERY`: N updates, a sync each EVERY, then exits without a drop.
//! `open DIR [read]`: opens, asks the first lengths (after reading a slice of the messages), exits without a drop.
//! `close DIR`: opens and drops, which saves everything.

use chronicle::{FieldIndexKind, StateOperation, StateRegistration, StateStrategy, Store, StoreConfig};
use std::path::Path;
use std::time::Instant;

const MESSAGES: usize = 276_000;

fn message(n: usize) -> Vec<u8> {
    let text = "a quiet owl counts the stars above the pond ".repeat(35);
    format!(
        "{{\"id\":\"{n}\",\"participant\":\"owl\",\"timestamp\":{},\"metadata\":{{\"channelId\":\"room-{}\",\"external\":{{\"channelId\":\"pond-{}\"}}}},\"content\":[{{\"type\":\"text\",\"text\":\"{text}{n}\"}}]}}",
        1_700_000_000_000u64 + n as u64 * 1000,
        n % 40,
        n % 60,
    )
    .into_bytes()
}

fn rss_mb() -> u64 {
    let status = std::fs::read_to_string("/proc/self/status").unwrap();
    let line = status.lines().find(|line| line.starts_with("VmRSS")).unwrap();
    line.split_whitespace().nth(1).unwrap().parse::<u64>().unwrap() / 1024
}

fn written_mb() -> u64 {
    let io = std::fs::read_to_string("/proc/self/io").unwrap();
    let line = io.lines().find(|line| line.starts_with("write_bytes")).unwrap();
    line.split_whitespace().nth(1).unwrap().parse::<u64>().unwrap() / 1_000_000
}

fn sizes(path: &Path) -> String {
    ["records.log", "state.bin", "state-indexes.bin"]
        .map(|name| format!("{name} {:.1} MB", std::fs::metadata(path.join(name)).unwrap().len() as f64 / 1e6))
        .join(", ")
}

fn config(path: &Path) -> StoreConfig {
    StoreConfig { path: path.to_owned(), blob_cache_size: 100, create_if_missing: false }
}

fn list(store: &Store, id: &str, delta: u64, full: u64) {
    let strategy = StateStrategy::AppendLog { delta_snapshot_every: delta, full_snapshot_every: full };
    store.register_state(StateRegistration { id: id.into(), strategy, initial_value: None }).unwrap();
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let path = Path::new(&args[2]);
    match args[1].as_str() {
        "build" => {
            let store = Store::create(StoreConfig { create_if_missing: true, ..config(path) }).unwrap();
            list(&store, "messages", 50, 100);
            list(&store, "inference-log", 100, 10);
            for start in (0..MESSAGES).step_by(1000) {
                store.append_many_to_state("messages", (start..start + 1000).map(message).collect()).unwrap();
            }
            let logged = (0..20_000).map(|n| format!("{{\"n\":{n},\"tokens\":\"{}\"}}", "x".repeat(600)).into_bytes());
            store.append_many_to_state("inference-log", logged.collect()).unwrap();
            let mut branches = vec![store.current_branch().id];
            branches.extend((1..14).map(|n| store.create_branch(&format!("branch-{n}"), None).unwrap().id));
            for branch in branches {
                for (field, kind) in [
                    ("/timestamp", FieldIndexKind::Number),
                    ("/metadata/channelId", FieldIndexKind::String),
                    ("/metadata/external/channelId", FieldIndexKind::String),
                ] {
                    store.register_state_field_index_on(branch, "messages", field, kind).unwrap();
                }
            }
            drop(store);
            println!("built: {}", sizes(path));
        }
        mode @ ("tail" | "steady") => {
            let steady = mode == "steady";
            let count: usize = args[4].parse().unwrap();
            let every: usize = if steady { args[5].parse().unwrap() } else { 50 };
            let store = Store::open(config(path)).unwrap();
            store.sync().unwrap();
            let encodes = store.checkpoint_encode_count();
            let log = std::fs::metadata(path.join("records.log")).unwrap().len();
            let started = Instant::now();
            let written = written_mb();
            let (mut unsaved, mut saves, mut seen) = (0, 0, store.checkpoint_encode_count());
            for n in 0.. {
                let len = || store.get_state_len("messages").unwrap().unwrap();
                let (state, operation) = match (args[3].as_str(), n % 100) {
                    ("redacts", _) => {
                        let at = len() - 10;
                        ("messages", StateOperation::Redact { start: at, end: at + 1 })
                    }
                    ("messages", _) => ("messages", StateOperation::Append(message(MESSAGES + n))),
                    ("log", _) | (_, 60..=84) => {
                        ("inference-log", StateOperation::Append(format!("{{\"n\":{n},\"tokens\":\"{}\"}}", "x".repeat(600)).into_bytes()))
                    }
                    (_, 85..=94) => ("settings", StateOperation::Set(format!("{{\"n\":{n}}}").into_bytes())),
                    (_, 95..=98) => ("messages", StateOperation::Edit { index: len() - 5, new_value: message(MESSAGES + n) }),
                    (_, 99) => {
                        let at = len() - 10;
                        ("messages", StateOperation::Redact { start: at, end: at + 1 })
                    }
                    _ => ("messages", StateOperation::Append(message(MESSAGES + n))),
                };
                store.update_state(state, operation).unwrap();
                unsaved += 1;
                if n % every == every - 1 {
                    store.sync().unwrap();
                    if store.checkpoint_encode_count() != seen {
                        (unsaved, saves, seen) = (0, saves + 1, store.checkpoint_encode_count());
                    }
                    if if steady { n + 1 >= count } else { unsaved == count } {
                        break;
                    }
                    assert!(n < 10 * count + 1000, "never {count} updates without a save");
                }
            }
            println!(
                "{mode} {}: {count} updates, a sync each {every}, {saves} saves and {unsaved} updates since, {} MB written in {} ms, log grew {:.1} MB, {} encodes",
                args[3],
                written_mb() - written,
                started.elapsed().as_millis(),
                (std::fs::metadata(path.join("records.log")).unwrap().len() - log) as f64 / 1e6,
                store.checkpoint_encode_count() - encodes,
            );
            std::process::exit(0);
        }
        "open" => {
            let started = Instant::now();
            let store = Store::open(config(path)).unwrap();
            let opened = started.elapsed();
            let after_open = rss_mb();
            let mut line = format!("open {} ms, {after_open} MB", opened.as_millis());
            if args.get(3).is_some() {
                let started = Instant::now();
                let slice = store.get_state_slice("messages", 0, 10).unwrap().unwrap();
                line += &format!("; a slice of {} bytes {} ms, {} MB", slice.len(), started.elapsed().as_millis(), rss_mb());
            }
            for id in ["messages", "inference-log"] {
                let (started, rebuilt) = (Instant::now(), store.state_reconstruction_count());
                let len = store.get_state_len(id).unwrap().unwrap();
                line += &format!(
                    "; first length of {id} ({len}) {:.1} ms, {} list reads, {} MB",
                    started.elapsed().as_secs_f64() * 1000.0,
                    store.state_reconstruction_count() - rebuilt,
                    rss_mb(),
                );
            }
            println!("{line}");
            std::process::exit(0);
        }
        "close" => drop(Store::open(config(path)).unwrap()),
        other => panic!("unknown command {other}"),
    }
}
