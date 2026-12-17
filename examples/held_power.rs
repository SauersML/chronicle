//! How old the note behind `branches.bin` is after a power cut. Made-up data only.
//! `write STORE SECONDS RATE FORM OUT` saves RATE records a second, and says in OUT what each save promised. FORM `burst` saves five and
//! then only calls sync once a second for 10 s, `quiet` saves five and then does nothing for 40 s. OUT gets a line a second in the pause too.
//! `look STORE OUT SCRATCH` reads what a cut left, then takes the last 1, 10 and 100 saves off the log.
use chronicle::{RecordInput, StateOperation, StateRegistration, StateStrategy, Store, StoreConfig};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

fn config(path: &Path) -> StoreConfig {
    StoreConfig { path: path.into(), blob_cache_size: 4, create_if_missing: false }
}

/// How many records the note names. `None` without a whole one.
fn noted(store: &Path) -> Option<u64> {
    let bytes = fs::read(store.join("branches.bin")).unwrap();
    let note = bytes.get(bytes.len().checked_sub(32)?..)?;
    let whole = note.starts_with(b"HLD\0") && crc32fast::hash(&note[..28]).to_le_bytes() == note[28..];
    whole.then(|| u64::from_le_bytes(note[4..12].try_into().unwrap()))
}

fn filled(path: &Path) -> Store {
    let store = Store::create(StoreConfig { create_if_missing: true, ..config(path) }).unwrap();
    store.register_state(StateRegistration { id: "list".into(), strategy: StateStrategy::List, initial_value: None }).unwrap();
    for n in 0..2_000 {
        store.update_state(&format!("state-{n}"), StateOperation::Set(b"0".to_vec())).unwrap();
    }
    store.checkpoint().unwrap();
    store
}

/// Five saves, then a minute in which sync is called every second with nothing new. The two lines mark the minute for strace.
fn idle(path: &Path) {
    let store = filled(path);
    for _ in 0..5 {
        store.append(RecordInput::raw("message", vec![b'a'; 2_600])).unwrap();
        store.sync().unwrap();
    }
    println!("IDLE BEGINS");
    for _ in 0..60 {
        std::thread::sleep(Duration::from_secs(1));
        store.sync().unwrap();
    }
    println!("IDLE ENDS");
}

fn write(path: &Path, seconds: u64, rate: u32, form: &str, out: &str) {
    let store = filled(path);
    let mut out = fs::File::create(out).unwrap();
    let start = Instant::now();
    let mut say = || {
        let log = fs::metadata(path.join("records.log")).unwrap().len();
        let line = format!("{} {log} {}\n", noted(path).expect("a note after each save"), start.elapsed().as_millis());
        out.write_all(line.as_bytes()).unwrap();
    };
    let pause = match form {
        "burst" => 10,
        "quiet" => 40,
        _ => 0,
    };
    let mut n = 0u32;
    while start.elapsed().as_secs() < seconds {
        n += 1;
        if n % 10 == 0 {
            store.update_state("state-1", StateOperation::Set(n.to_string().into_bytes())).unwrap();
        } else {
            store.append(RecordInput::raw("message", vec![b'a' + (n % 26) as u8; 2_600])).unwrap();
        }
        store.sync().unwrap();
        say();
        if pause == 0 {
            std::thread::sleep((Duration::from_secs(1) * n / rate).saturating_sub(start.elapsed()));
        } else if n % 5 != 0 {
            std::thread::sleep(Duration::from_millis(50));
        } else {
            for _ in 0..pause {
                std::thread::sleep(Duration::from_secs(1));
                if form == "burst" {
                    store.sync().unwrap();
                }
                say();
            }
        }
    }
}

fn look(store: &Path, out: &str, scratch: &Path) {
    let said = fs::read_to_string(out).unwrap();
    let lines: Vec<[u64; 3]> = said
        .lines()
        .map(|line| line.split(' ').map(|part| part.parse::<u64>().unwrap()).collect::<Vec<_>>().try_into().unwrap())
        .collect();
    let last = lines[lines.len() - 1];
    let mut saves = lines.clone();
    saves.dedup_by_key(|save| save[0]);
    let log = fs::metadata(store.join("records.log")).unwrap().len();
    assert!(log >= last[1], "the log lacks a promised save: {log} of {}", last[1]);
    let named = noted(store);
    let behind = saves.iter().filter(|save| Some(save[0]) > named).count();
    let since = lines.iter().rfind(|line| Some(line[0]) <= named).map_or(0, |line| line[2]);
    let mut line = format!("CUT note={} saves={} behind={behind} ms={}", named.is_some(), saves.len(), last[2] - since);
    for lost in [1, 10, 100] {
        let Some(at) = saves.len().checked_sub(lost + 1) else { continue };
        let copy = scratch.join(format!("lost-{lost}"));
        fs::create_dir_all(&copy).unwrap();
        for entry in fs::read_dir(store).unwrap().map(Result::unwrap).filter(|entry| entry.file_type().unwrap().is_file()) {
            fs::copy(entry.path(), copy.join(entry.file_name())).unwrap();
        }
        for entry in fs::read_dir(store).unwrap().map(Result::unwrap).filter(|entry| entry.file_type().unwrap().is_dir()) {
            fs::create_dir_all(copy.join(entry.file_name())).unwrap();
        }
        fs::File::options().write(true).open(copy.join("records.log")).unwrap().set_len(saves[at][1]).unwrap();
        let noticed = match Store::open(config(&copy)) {
            Ok(store) => store.recovery().is_some_and(|found| found.missing.is_some()),
            Err(refused) => refused.to_string().contains("lacks records") || panic!("{refused}"),
        };
        line += &format!(" lost{lost}={noticed}");
    }
    println!("{line}");
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let path = PathBuf::from(&args[1]);
    if args[0] == "look" {
        return look(&path, &args[2], Path::new(&args[3]));
    }
    if args[0] == "idle" {
        return idle(&path);
    }
    write(&path, args[2].parse().unwrap(), args[3].parse().unwrap(), &args[4], &args[5]);
}
