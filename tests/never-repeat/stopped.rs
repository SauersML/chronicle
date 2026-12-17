//! For the kill test of `convert`: what `examples/convert.rs` can't be asked.
//!
//! stopped open DIR                      open it as a store that must exist
//! stopped create DIR                    open it, or make a store where there is none
//! stopped copy patches|whole FROM TO    the first pass beside a writer
//! stopped branch DIR                    make a branch, which the log doesn't show
//! stopped write DIR MS [TAG]            go on writing small changes for that long, and sync now and then
//! stopped mix DIR TURNS                 plain records between the changes of states, some with the very bytes of a value
//! stopped noted DIR                     sync twice, then a state change and three plain records with one sync, and end without closing
//! stopped patched DIR                   keep one more state as patches, which has no value yet
//! stopped last DIR journal|state|raw|filled|empty    sync, write one more record of that kind (raw: behind an empty one), and end without closing
//! stopped records DIR                   a digest of every made-up plain record, with all that it holds

use chronicle::convert::{copy_records, Form, Limits};
use chronicle::{RecordInput, RecordLog, StateOperation, StateRegistration, StateStrategy, Store, StoreConfig};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::time::{Duration, Instant};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let config = |path: &str, create| StoreConfig { path: Path::new(path).into(), blob_cache_size: 10, create_if_missing: create };
    let fail = |error: chronicle::StoreError| -> ! {
        println!("refused: {error}");
        std::process::exit(3)
    };
    match args[..] {
        ["open", dir] => println!("opened, {} branches", Store::open(config(dir, false)).unwrap_or_else(|e| fail(e)).list_branches().len()),
        ["create", dir] => println!("opened, {} branches", Store::open_or_create(config(dir, true)).unwrap_or_else(|e| fail(e)).list_branches().len()),
        ["copy", form, from, to] => {
            let form = if form == "whole" { Form::Whole } else { Form::Patches(Limits { times: 2, patches: 256 }) };
            println!("{:?}", copy_records(from.as_ref(), to.as_ref(), form).unwrap_or_else(|e| fail(e)))
        }
        ["branch", dir] => {
            let store = Store::open(config(dir, false)).unwrap_or_else(|e| fail(e));
            store.create_branch("made after the conversion", None).unwrap();
            store.sync().unwrap();
        }
        ["mix", dir, turns] => {
            let store = Store::open(config(dir, false)).unwrap_or_else(|e| fail(e));
            for (id, strategy) in [
                ("job/1/notes", StateStrategy::Snapshot),
                ("job/1/log", StateStrategy::AppendLog { delta_snapshot_every: 10, full_snapshot_every: 10 }),
                ("job/2/notes", StateStrategy::Snapshot),
            ] {
                store.register_state(StateRegistration { id: id.into(), strategy, initial_value: None }).unwrap();
            }
            for n in 1..=turns.parse::<usize>().unwrap() {
                let whole = format!("{{\"turn\":{n},\"text\":\"{}\"}}", "made up ".repeat(n * 37 % 900)).into_bytes();
                let before = store.append(RecordInput::raw("made-up/raw", whole.clone())).unwrap();
                store.update_state("job/1/notes", StateOperation::Set(whole.clone())).unwrap();
                store.update_state("job/1/log", StateOperation::Append(whole.clone())).unwrap();
                let mut entry = RecordInput::json("made-up/journal", &serde_json::json!({ "n": n, "text": "word ".repeat(n * 53 % 3000) })).unwrap();
                entry.caused_by = vec![before.id];
                entry.linked_to = vec![before.id, before.id];
                store.append(entry).unwrap();
                store.update_state("job/2/notes", StateOperation::Set(whole)).unwrap();
                if n % 5 == 0 {
                    store.append(RecordInput::raw("made-up/raw", Vec::new())).unwrap();
                }
            }
            store.sync().unwrap();
        }
        ["noted", dir] => {
            let store = Store::open(config(dir, false)).unwrap_or_else(|e| fail(e));
            store.update_state("small", StateOperation::Set(b"{\"saved\":true}".to_vec())).unwrap();
            store.sync().unwrap();
            store.sync().unwrap();
            store.update_state("small", StateOperation::Set(b"{\"saved\":false}".to_vec())).unwrap();
            for n in 0..3 {
                store.append(RecordInput::json("made-up/journal", &serde_json::json!({ "noted": n })).unwrap()).unwrap();
            }
            store.sync().unwrap();
            std::process::exit(0); // Nothing is closed, so nothing more is saved.
        }
        ["patched", dir] => {
            let store = Store::open(config(dir, false)).unwrap_or_else(|e| fail(e));
            store.register_state(StateRegistration { id: "as patches".into(), strategy: StateStrategy::Patch, initial_value: None }).unwrap();
            store.sync().unwrap();
        }
        ["last", dir, kind] => {
            let store = Store::open(config(dir, false)).unwrap_or_else(|e| fail(e));
            if kind == "raw" {
                store.append(RecordInput::raw("made-up/raw", Vec::new())).unwrap();
            }
            store.sync().unwrap();
            let text = "made up ".repeat(9);
            match kind {
                "journal" => store.append(RecordInput::json("made-up/journal", &text).unwrap()).unwrap(),
                "state" => store.update_state("small", StateOperation::Set(format!("{text:?}").into_bytes())).unwrap(),
                "empty" => store.append(RecordInput::raw("made-up/raw", Vec::new())).unwrap(),
                _ => store.append(RecordInput::raw("made-up/raw", text.into_bytes())).unwrap(),
            };
            std::process::exit(0); // Nothing is closed, so nothing more is saved.
        }
        ["records", dir] => {
            let (mut all, mut count) = (Sha256::new(), 0);
            for read in RecordLog::open(Path::new(dir).join("records.log")).unwrap_or_else(|e| fail(e)).iter() {
                let (_, record) = read.unwrap();
                if record.record_type.starts_with("made-up/") {
                    all.update(format!("{record:?}"));
                    count += 1;
                }
            }
            println!("records {:x} of {count}", all.finalize());
        }
        ["write", dir, ms, ref tag @ ..] => {
            let tag = tag.first().unwrap_or(&"beside");
            let store = Store::open(config(dir, false)).unwrap_or_else(|e| fail(e));
            let (began, mut n) = (Instant::now(), 0);
            println!("go");
            while began.elapsed() < Duration::from_millis(ms.parse().unwrap()) {
                n += 1;
                store.update_state("messages", StateOperation::Append(format!("{{\"id\":\"{tag}-{n}\",\"text\":\"{}\"}}", "word ".repeat(n % 90)).into_bytes())).unwrap();
                store.update_state("small", StateOperation::Set(format!("{{\"turn\":{n}}}").into_bytes())).unwrap();
                if n % 3 == 0 {
                    store.append(RecordInput::json("made-up/journal", &serde_json::json!({ "n": n, "tag": tag, "text": "word ".repeat(n * 53 % 3000) })).unwrap()).unwrap();
                }
                if n % 25 == 0 {
                    store.sync().unwrap();
                }
                std::thread::sleep(Duration::from_millis(1));
            }
            println!("{n} turns");
        }
        _ => panic!("stopped open DIR | create DIR | copy patches|whole FROM TO | branch DIR | write DIR MS [TAG] | mix DIR TURNS | noted DIR | patched DIR | last DIR KIND | records DIR"),
    }
}
