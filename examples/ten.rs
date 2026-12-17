//! A made-up store of ten years: its records, one long list and its states lie mixed in the log, as programs write them.
//! `make DIR RECORDS STATES BRANCHES`, then `open DIR STATES` in a new process.
use chronicle::types::{RecordInput, Sequence, StateOperation, StateRegistration, StateStrategy};
use chronicle::{Store, StoreConfig};
use std::path::PathBuf;
use std::time::Instant;

fn memory(field: &str) -> u64 {
    let status = std::fs::read_to_string("/proc/self/status").unwrap();
    let line = status.lines().find(|line| line.starts_with(field)).unwrap();
    line.split_whitespace().nth(1).unwrap().parse::<u64>().unwrap() / 1024
}

fn say<T>(what: &str, work: impl FnOnce() -> T) -> T {
    let began = Instant::now();
    let result = work();
    let took = began.elapsed().as_secs_f64() * 1e3;
    println!("TEN {what}: {took:.1} ms, memory {} MB (highest {})", memory("VmRSS"), memory("VmHWM"));
    result
}

fn state(n: usize) -> String {
    format!("agents/made-up-{:06}/part-{}", n / 8, n % 8)
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let path = PathBuf::from(&args[2]);
    let config = StoreConfig { path: path.clone(), blob_cache_size: 16, create_if_missing: true };
    let n: Vec<usize> = args[3..].iter().map(|n| n.parse().unwrap()).collect();
    if args[1] == "make" {
        let (records, states, branches) = (n[0], n[1], n[2]);
        let began = Instant::now();
        let store = Store::create(config).unwrap();
        store.register_state(StateRegistration { id: "list".into(), strategy: StateStrategy::List, initial_value: None }).unwrap();
        // Each state is set five times, spread over the whole life.
        let every = records / (states * 5);
        let (mut items, mut set) = (0, 0);
        for i in 0..records {
            if i % 12 == 0 {
                let item = format!("{{\"id\":{items},\"text\":\"{}\"}}", "made up ".repeat(35));
                store.update_state("list", StateOperation::Append(item.into_bytes())).unwrap();
                items += 1;
            } else if i % every == 1 {
                store.update_state(&state(set % states), StateOperation::Set(format!("{{\"value\":{i}}}").into_bytes())).unwrap();
                set += 1;
            } else {
                store.append(RecordInput::raw("event", format!("{{\"event\":{i}}}").into_bytes())).unwrap();
            }
            if i % (records / branches) == records / branches - 1 {
                store.create_branch(&format!("branch-{i}"), None).unwrap();
            }
            if i % 10_000 == 9_999 {
                store.sync().unwrap();
            }
        }
        store.sync().unwrap();
        println!("TEN made: {records} records, {items} of them list entries, {set} changes to {states} states, {} branches, {:.0} s",
            store.list_branches().len(), began.elapsed().as_secs_f64());
        drop(store);
        for file in ["records.log", "records.rows", "records.idx", "state.bin", "state.journal", "branches.bin"] {
            println!("TEN file {file}: {} bytes", std::fs::metadata(path.join(file)).map_or(0, |m| m.len()));
        }
        return;
    }
    let store = say("open", || Store::open(config).unwrap());
    say("newest 200 entries of the list", || store.get_state_tail("list", 200).unwrap().unwrap());
    say("every state but the list", || (0..n[0]).for_each(|i| assert!(store.get_state(&state(i)).unwrap().is_some())));
    say("one change and a sync", || {
        store.update_state(&state(0), StateOperation::Set(b"{\"value\":1}".to_vec())).unwrap();
        store.sync().unwrap();
    });
    let head = store.current_branch().head.0;
    let branch = store.current_branch().id;
    say("20 states at 20 earlier moments", || {
        for i in 1..=20 {
            store.get_state_at_on(branch, &state(i * 37 % n[0]), Sequence(head / 21 * i as u64)).unwrap();
        }
    });
    say("newest 200 entries again", || store.get_state_tail("list", 200).unwrap().unwrap());
    let whole = say("the whole list", || store.get_state("list").unwrap().unwrap());
    println!("TEN the list has {} bytes", whole.len());
}
