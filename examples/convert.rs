//! convert patches TIMES COUNT FROM TO | whole FROM TO | share DIR | blobs DIR

use chronicle::convert::{convert, named_blobs, Form, Limits};
use chronicle::{BranchId, RecordLog, StateOperation, StateUpdateRecord};
use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::time::Instant;

/// What each state's records take in the log, by the name of their operation.
fn share(dir: &Path) -> String {
    let log = RecordLog::open(dir.join("records.log")).unwrap();
    let mut shares = BTreeMap::<(String, String), (u64, u64)>::new();
    let mut last: Option<((String, String), u64)> = None;
    let mut patches = HashMap::<(BranchId, String), u64>::new();
    let (mut gaps, mut longest) = (Vec::new(), 0);
    for read in log.iter() {
        let (offset, record) = read.unwrap();
        if let Some((key, at)) = last.take() {
            let share = shares.entry(key).or_default();
            *share = (share.0 + 1, share.1 + offset - at);
        }
        let mut key = (record.record_type.clone(), String::new());
        if let Ok(update) = StateUpdateRecord::decode(&record) {
            let operation = format!("{:?}", std::mem::discriminant(&update.operation));
            let name = match &update.operation {
                StateOperation::Patch(patch) => {
                    longest = longest.max(patch.patches);
                    let before = patches.insert((record.branch, update.state_id.clone()), offset);
                    gaps.extend(before.map(|before| offset - before));
                    "Patch".to_string()
                }
                StateOperation::Set(_) => "Set".to_string(),
                StateOperation::Snapshot(_) => "Snapshot".to_string(),
                StateOperation::DeltaSnapshot(_) => "DeltaSnapshot".to_string(),
                StateOperation::List(list) => format!("List ({:?})", list.copied),
                _ => operation,
            };
            key = (update.state_id, name);
        }
        last = Some((key, offset));
    }
    if let Some((key, at)) = last {
        let share = shares.entry(key).or_default();
        *share = (share.0 + 1, share.1 + log.size() - at);
    }
    gaps.sort();
    let gap = |part: usize| gaps.get((gaps.len() * part / 100).min(gaps.len().saturating_sub(1))).copied();
    let mut lines = vec![format!(
        "most patches in a row {longest}; bytes between two patches of a table: half {:?}, 90% {:?}, most {:?}",
        gap(50), gap(90), gap(100)
    )];
    lines.extend(shares.iter().map(|((id, kind), (count, bytes))| format!("  {id} {kind}: {count} records, {bytes} bytes")));
    lines.join("\n")
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let began = Instant::now();
    let done = match args[..] {
        ["patches", times, patches, from, to] => {
            let limits = Limits { times: times.parse().unwrap(), patches: patches.parse().unwrap() };
            format!("{:?}", convert(from.as_ref(), to.as_ref(), Form::Patches(limits)).unwrap())
        }
        ["whole", from, to] => format!("{:?}", convert(from.as_ref(), to.as_ref(), Form::Whole).unwrap()),
        ["share", dir] => share(dir.as_ref()),
        ["blobs", dir] => {
            let (named, lost) = named_blobs(dir.as_ref()).unwrap();
            let lost: Vec<String> = lost.iter().map(|hash| format!("\n  {}", hash.to_hex())).collect();
            format!("{named} named by values, {} can't be read{}", lost.len(), lost.concat())
        }
        _ => panic!("convert patches TIMES COUNT FROM TO | whole FROM TO | share DIR | blobs DIR"),
    };
    let memory = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
    let peak = memory.lines().find(|line| line.starts_with("VmHWM")).unwrap_or("").to_string();
    println!("{} took {:.2} s, {peak}: {done}", args[0], began.elapsed().as_secs_f64());
}
