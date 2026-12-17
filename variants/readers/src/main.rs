#![allow(dead_code)]

mod here {
    use new::*;
    use serde_json::{json, Value};
    fn b(v: &Value) -> Vec<u8> { serde_json::to_vec(v).unwrap() }
    pub fn open(p: &std::path::Path) -> Store {
        Store::open_or_create(StoreConfig { path: p.into(), blob_cache_size: 1, create_if_missing: true }).unwrap()
    }
    /// 700 entries (100 of them large) and a table of 400 keys, registered the way context-manager registers them.
    pub fn start(p: &std::path::Path) {
        let s = open(p);
        let list = StateStrategy::AppendLog { delta_snapshot_every: 50, full_snapshot_every: 10 };
        s.register_state(StateRegistration { id: "list".into(), strategy: list, initial_value: None }).unwrap();
        s.register_state(StateRegistration { id: "table".into(), strategy: StateStrategy::Snapshot, initial_value: None }).unwrap();
        for i in 0..700 { s.update_state("list", StateOperation::Append(b(&json!({"n": i, "text": "x".repeat(if i < 100 { 9_000 } else { 9 })})))).unwrap(); }
        let table: serde_json::Map<String, Value> = (0..400).map(|k| (format!("k{k}"), json!({"level": 0, "ids": [k]}))).collect();
        s.update_state("table", StateOperation::Set(b(&json!({"version": 1, "rows": table})))).unwrap();
    }
    /// Changes: edits, appends and removals in the list; in the table one key, a new key, a list inside a row.
    pub fn write(p: &std::path::Path, from: usize, n: usize, truth: &mut Vec<(u64, Value, Value)>) {
        let s = open(p);
        let (mut list, mut table) = truth.last().map(|t| (t.1.clone(), t.2.clone())).unwrap_or_else(|| now(&s));
        for i in from..from + n {
            let len = list.as_array().unwrap().len();
            match i % 20 {
                0 => { let v = json!({"n": i, "text": "new"}); s.update_state("list", StateOperation::Append(b(&v))).unwrap(); list.as_array_mut().unwrap().push(v); }
                1 => { s.update_state("list", StateOperation::Redact { start: 150, end: 151 }).unwrap(); list.as_array_mut().unwrap().remove(150); }
                _ => { let at = 100 + i % (len - 100); let v = json!({"n": i, "text": i, "x": 0.1 * i as f64}); s.update_state("list", StateOperation::Edit { index: at, new_value: b(&v) }).unwrap(); list[at] = v; }
            }
            let key = format!("k{}", if i % 7 == 0 { 400 + i } else { i % 400 });
            let inner = if i % 3 == 0 && table["rows"].get(&key).is_some() {
                table["rows"][&key]["ids"].as_array_mut().unwrap().push(json!(i));
                StateOperation::Field { name: key, operation: Box::new(StateOperation::Field { name: "ids".into(), operation: Box::new(StateOperation::Append(b(&json!(i)))) }) }
            } else {
                let v = json!({"level": i, "ids": [i, 1.5 * i as f64]});
                table["rows"][&key] = v.clone();
                StateOperation::Field { name: key, operation: Box::new(StateOperation::Set(b(&v))) }
            };
            s.update_state("table", StateOperation::Field { name: "rows".into(), operation: Box::new(inner) }).unwrap();
            if i % 50 == 49 || i + 1 == from + n { truth.push((s.current_branch().head.0, list.clone(), table.clone())); }
        }
    }
    fn now(s: &Store) -> (Value, Value) {
        let get = |id: &str| serde_json::from_slice(&s.get_state(id).unwrap().unwrap()).unwrap();
        (get("list"), get("table"))
    }
    pub fn check(p: &std::path::Path, truth: &[(u64, Value, Value)]) -> String {
        let s = open(p);
        let (mut wrong, mut copies) = (0, 0);
        let last = truth.last().unwrap();
        for (id, v) in [("list", &last.1), ("table", &last.2)] { if s.get_state(id).unwrap().unwrap() != b(v) { wrong += 1; } }
        let t = std::time::Instant::now();
        let mut looked = 0;
        for (at, list, table) in truth.iter().step_by(truth.len() / 60 + 1) {
            looked += 2;
            if s.get_state_at("list", Sequence(*at)).unwrap().unwrap() != b(list) { wrong += 1; }
            if s.get_state_at("table", Sequence(*at)).unwrap().unwrap() != b(table) { wrong += 1; }
        }
        let ms = t.elapsed().as_millis() / looked;
        for r in s.iter_from(Sequence(0)) {
            let r = r.unwrap().1;
            if r.record_type == "state_update" && matches!(StateUpdateRecord::decode(&r).unwrap().operation, StateOperation::Snapshot(_)) { copies += 1; }
        }
        format!("{wrong} wrong of {} values, {ms} ms for an earlier one, {copies} full copies so far", looked + 2)
    }
}

mod old60 {
    use v060::*;
    use serde_json::{json, Value};
    fn b(v: &Value) -> Vec<u8> { serde_json::to_vec(v).unwrap() }
    pub fn open(p: &std::path::Path) -> Store {
        Store::open_or_create(StoreConfig { path: p.into(), blob_cache_size: 1, create_if_missing: true }).unwrap()
    }
    /// 700 entries (100 of them large) and a table of 400 keys, registered the way context-manager registers them.
    pub fn start(p: &std::path::Path) {
        let s = open(p);
        let list = StateStrategy::AppendLog { delta_snapshot_every: 50, full_snapshot_every: 10 };
        s.register_state(StateRegistration { id: "list".into(), strategy: list, initial_value: None }).unwrap();
        s.register_state(StateRegistration { id: "table".into(), strategy: StateStrategy::Snapshot, initial_value: None }).unwrap();
        for i in 0..700 { s.update_state("list", StateOperation::Append(b(&json!({"n": i, "text": "x".repeat(if i < 100 { 9_000 } else { 9 })})))).unwrap(); }
        let table: serde_json::Map<String, Value> = (0..400).map(|k| (format!("k{k}"), json!({"level": 0, "ids": [k]}))).collect();
        s.update_state("table", StateOperation::Set(b(&json!({"version": 1, "rows": table})))).unwrap();
    }
    /// Changes: edits, appends and removals in the list; in the table one key, a new key, a list inside a row.
    pub fn write(p: &std::path::Path, from: usize, n: usize, truth: &mut Vec<(u64, Value, Value)>) {
        let s = open(p);
        let (mut list, mut table) = truth.last().map(|t| (t.1.clone(), t.2.clone())).unwrap_or_else(|| now(&s));
        for i in from..from + n {
            let len = list.as_array().unwrap().len();
            match i % 20 {
                0 => { let v = json!({"n": i, "text": "new"}); s.update_state("list", StateOperation::Append(b(&v))).unwrap(); list.as_array_mut().unwrap().push(v); }
                1 => { s.update_state("list", StateOperation::Redact { start: 150, end: 151 }).unwrap(); list.as_array_mut().unwrap().remove(150); }
                _ => { let at = 100 + i % (len - 100); let v = json!({"n": i, "text": i, "x": 0.1 * i as f64}); s.update_state("list", StateOperation::Edit { index: at, new_value: b(&v) }).unwrap(); list[at] = v; }
            }
            let key = format!("k{}", if i % 7 == 0 { 400 + i } else { i % 400 });
            let inner = if i % 3 == 0 && table["rows"].get(&key).is_some() {
                table["rows"][&key]["ids"].as_array_mut().unwrap().push(json!(i));
                StateOperation::Field { name: key, operation: Box::new(StateOperation::Field { name: "ids".into(), operation: Box::new(StateOperation::Append(b(&json!(i)))) }) }
            } else {
                let v = json!({"level": i, "ids": [i, 1.5 * i as f64]});
                table["rows"][&key] = v.clone();
                StateOperation::Field { name: key, operation: Box::new(StateOperation::Set(b(&v))) }
            };
            s.update_state("table", StateOperation::Field { name: "rows".into(), operation: Box::new(inner) }).unwrap();
            if i % 50 == 49 || i + 1 == from + n { truth.push((s.current_branch().head.0, list.clone(), table.clone())); }
        }
    }
    fn now(s: &Store) -> (Value, Value) {
        let get = |id: &str| serde_json::from_slice(&s.get_state(id).unwrap().unwrap()).unwrap();
        (get("list"), get("table"))
    }
    pub fn check(p: &std::path::Path, truth: &[(u64, Value, Value)]) -> String {
        let s = open(p);
        let (mut wrong, mut copies) = (0, 0);
        let last = truth.last().unwrap();
        for (id, v) in [("list", &last.1), ("table", &last.2)] { if s.get_state(id).unwrap().unwrap() != b(v) { wrong += 1; } }
        let t = std::time::Instant::now();
        let mut looked = 0;
        for (at, list, table) in truth.iter().step_by(truth.len() / 60 + 1) {
            looked += 2;
            if s.get_state_at("list", Sequence(*at)).unwrap().unwrap() != b(list) { wrong += 1; }
            if s.get_state_at("table", Sequence(*at)).unwrap().unwrap() != b(table) { wrong += 1; }
        }
        let ms = t.elapsed().as_millis() / looked;
        for r in s.iter_from(Sequence(0)) {
            let r = r.unwrap().1;
            if r.record_type == "state_update" && matches!(StateUpdateRecord::decode(&r).unwrap().operation, StateOperation::Snapshot(_)) { copies += 1; }
        }
        format!("{wrong} wrong of {} values, {ms} ms for an earlier one, {copies} full copies so far", looked + 2)
    }
}

mod old81 {
    use v081::*;
    use serde_json::{json, Value};
    fn b(v: &Value) -> Vec<u8> { serde_json::to_vec(v).unwrap() }
    pub fn open(p: &std::path::Path) -> Store {
        Store::open_or_create(StoreConfig { path: p.into(), blob_cache_size: 1, create_if_missing: true }).unwrap()
    }
    /// 700 entries (100 of them large) and a table of 400 keys, registered the way context-manager registers them.
    pub fn start(p: &std::path::Path) {
        let s = open(p);
        let list = StateStrategy::AppendLog { delta_snapshot_every: 50, full_snapshot_every: 10 };
        s.register_state(StateRegistration { id: "list".into(), strategy: list, initial_value: None }).unwrap();
        s.register_state(StateRegistration { id: "table".into(), strategy: StateStrategy::Snapshot, initial_value: None }).unwrap();
        for i in 0..700 { s.update_state("list", StateOperation::Append(b(&json!({"n": i, "text": "x".repeat(if i < 100 { 9_000 } else { 9 })})))).unwrap(); }
        let table: serde_json::Map<String, Value> = (0..400).map(|k| (format!("k{k}"), json!({"level": 0, "ids": [k]}))).collect();
        s.update_state("table", StateOperation::Set(b(&json!({"version": 1, "rows": table})))).unwrap();
    }
    /// Changes: edits, appends and removals in the list; in the table one key, a new key, a list inside a row.
    pub fn write(p: &std::path::Path, from: usize, n: usize, truth: &mut Vec<(u64, Value, Value)>) {
        let s = open(p);
        let (mut list, mut table) = truth.last().map(|t| (t.1.clone(), t.2.clone())).unwrap_or_else(|| now(&s));
        for i in from..from + n {
            let len = list.as_array().unwrap().len();
            match i % 20 {
                0 => { let v = json!({"n": i, "text": "new"}); s.update_state("list", StateOperation::Append(b(&v))).unwrap(); list.as_array_mut().unwrap().push(v); }
                1 => { s.update_state("list", StateOperation::Redact { start: 150, end: 151 }).unwrap(); list.as_array_mut().unwrap().remove(150); }
                _ => { let at = 100 + i % (len - 100); let v = json!({"n": i, "text": i, "x": 0.1 * i as f64}); s.update_state("list", StateOperation::Edit { index: at, new_value: b(&v) }).unwrap(); list[at] = v; }
            }
            let key = format!("k{}", if i % 7 == 0 { 400 + i } else { i % 400 });
            let inner = if i % 3 == 0 && table["rows"].get(&key).is_some() {
                table["rows"][&key]["ids"].as_array_mut().unwrap().push(json!(i));
                StateOperation::Field { name: key, operation: Box::new(StateOperation::Field { name: "ids".into(), operation: Box::new(StateOperation::Append(b(&json!(i)))) }) }
            } else {
                let v = json!({"level": i, "ids": [i, 1.5 * i as f64]});
                table["rows"][&key] = v.clone();
                StateOperation::Field { name: key, operation: Box::new(StateOperation::Set(b(&v))) }
            };
            s.update_state("table", StateOperation::Field { name: "rows".into(), operation: Box::new(inner) }).unwrap();
            if i % 50 == 49 || i + 1 == from + n { truth.push((s.current_branch().head.0, list.clone(), table.clone())); }
        }
    }
    fn now(s: &Store) -> (Value, Value) {
        let get = |id: &str| serde_json::from_slice(&s.get_state(id).unwrap().unwrap()).unwrap();
        (get("list"), get("table"))
    }
    pub fn check(p: &std::path::Path, truth: &[(u64, Value, Value)]) -> String {
        let s = open(p);
        let (mut wrong, mut copies) = (0, 0);
        let last = truth.last().unwrap();
        for (id, v) in [("list", &last.1), ("table", &last.2)] { if s.get_state(id).unwrap().unwrap() != b(v) { wrong += 1; } }
        let t = std::time::Instant::now();
        let mut looked = 0;
        for (at, list, table) in truth.iter().step_by(truth.len() / 60 + 1) {
            looked += 2;
            if s.get_state_at("list", Sequence(*at)).unwrap().unwrap() != b(list) { wrong += 1; }
            if s.get_state_at("table", Sequence(*at)).unwrap().unwrap() != b(table) { wrong += 1; }
        }
        let ms = t.elapsed().as_millis() / looked;
        for r in s.iter_from(Sequence(0)) {
            let r = r.unwrap().1;
            if r.record_type == "state_update" && matches!(StateUpdateRecord::decode(&r).unwrap().operation, StateOperation::Snapshot(_)) { copies += 1; }
        }
        format!("{wrong} wrong of {} values, {ms} ms for an earlier one, {copies} full copies so far", looked + 2)
    }
}

fn main() {
    let dir = tempfile::TempDir::new().unwrap();
    let p = dir.path().join("s");
    let mut truth = Vec::new();
    here::start(&p);
    here::write(&p, 0, 1_500, &mut truth);
    println!("written by this build: {}", here::check(&p, &truth));
    println!("read by 0.6.0:         {}", old60::check(&p, &truth));
    println!("read by 0.8.1:         {}", old81::check(&p, &truth));
    old60::write(&p, 1_500, 800, &mut truth);
    println!("0.6.0 wrote on, here:  {}", here::check(&p, &truth));
    old81::write(&p, 2_300, 800, &mut truth);
    println!("0.8.1 wrote on, here:  {}", here::check(&p, &truth));
    here::write(&p, 3_100, 800, &mut truth);
    println!("this build again:      {}", here::check(&p, &truth));
    println!("read by 0.6.0:         {}", old60::check(&p, &truth));
}
