
// ===== Bodies whose patches name their text in the log, as the store itself writes them. Follows attack5.rs in one file. =====

/// A message as an app has it in view, and the record and item that brought this text.
#[derive(Clone)]
struct Said {
    text: String,
    from: Option<(u64, u32)>,
}

struct Side {
    branch: BranchId,
    name: String,
    view: Vec<Said>,
    earlier: Vec<(Sequence, Vec<Said>)>,
}

/// Messages and the bodies made of them, on branches made at any earlier moment.
struct Talk {
    path: std::path::PathBuf,
    store: Option<Store>,
    dice: Dice,
    sides: Vec<Side>,
    known: Vec<Said>,
    bodies: Vec<Written>,
    /// For each body, the texts that the app had in view.
    views: Vec<BTreeSet<(u64, u32)>>,
    most: usize,
    keep: usize,
    turns: usize,
    branching: bool,
    reopening: bool,
    edits: bool,
}

fn quoted(text: &str) -> Vec<u8> {
    format!("\"{text}\"").into_bytes()
}

fn a_text(dice: &mut Dice, known: &[Said], most: usize) -> String {
    match dice.below(10) {
        0 if !known.is_empty() => known[dice.below(known.len())].text.clone(),
        1 if !known.is_empty() => {
            let from = &known[dice.below(known.len())].text;
            let start = dice.below(from.len());
            let end = start + dice.below(from.len() - start + 1);
            format!("Before: {} - {}", &from[start..end], dice.text(100))
        }
        2 => {
            let one = dice.text(most / 2);
            format!("{one}{one}")
        }
        3 => format!("{}{}", "The same start as many others have, long enough to be named. ".repeat(3), dice.text(200)),
        _ => dice.text(most),
    }
}

/// Log one or more texts in one of the ways a store has.
fn log_texts(store: &Store, dice: &mut Dice, known: &[Said], branch: BranchId, most: usize, edits: bool) -> Vec<Said> {
    let text = a_text(dice, known, most);
    let list = ["list", "places"][dice.below(2)];
    let one = |record: Record, text: String| vec![Said { text, from: Some((record.id.0, 0)) }];
    match dice.below(7) {
        0 => one(store.append_on(branch, RecordInput::raw("message", quoted(&text))).unwrap(), text),
        1 => one(store.append_on(branch, RecordInput::json("note", &text).unwrap()).unwrap(), text),
        2 if edits => {
            let len = store.get_state_len_on(branch, list).unwrap().unwrap_or(0);
            let operation = match len {
                0 => StateOperation::Append(quoted(&text)),
                _ => StateOperation::Edit { index: dice.below(len), new_value: quoted(&text) },
            };
            one(store.update_state_on(branch, list, operation).unwrap(), text)
        }
        3 | 4 => {
            let mut texts = vec![text];
            for _ in 0..1 + dice.below(3) {
                let next = if dice.below(4) == 0 { texts[0].clone() } else { a_text(dice, known, most) };
                texts.push(next);
            }
            let items: Vec<Vec<u8>> = texts.iter().map(|text| quoted(text)).collect();
            let id = store.update_state_on(branch, list, StateOperation::AppendMany(items)).unwrap().id.0;
            (0u32..).zip(texts).map(|(item, text)| Said { text, from: Some((id, item)) }).collect()
        }
        _ => one(store.update_state_on(branch, list, StateOperation::Append(quoted(&text))).unwrap(), text),
    }
}

fn as_body(state: &str, view: &[Said]) -> Vec<u8> {
    let messages: Vec<String> = view.iter().map(|said| format!("{{\"role\":\"user\",\"content\":\"{}\"}}", said.text)).collect();
    let system = "Be kind. ".repeat(60);
    format!("{{\"system\":\"You help with {state}. {system}\",\"messages\":[{}]}}", messages.join(",")).into_bytes()
}

impl Talk {
    fn new(path: &Path, seed: u64, most: usize, keep: usize) -> Talk {
        let store = open(path);
        let states = [
            ("body", StateStrategy::PatchFromLog),
            ("other body", StateStrategy::PatchFromLog),
            ("list", LIST),
            ("places", StateStrategy::List),
        ];
        for (id, strategy) in states {
            store.register_state(StateRegistration { id: id.into(), strategy, initial_value: None }).unwrap();
        }
        let first = store.current_branch();
        let side = Side { branch: first.id, name: first.name.clone(), view: Vec::new(), earlier: Vec::new() };
        Talk {
            path: path.into(),
            store: Some(store),
            dice: Dice(seed),
            sides: vec![side],
            known: Vec::new(),
            bodies: Vec::new(),
            views: Vec::new(),
            most,
            keep,
            turns: 0,
            branching: true,
            reopening: true,
            edits: true,
        }
    }

    fn reopen(&mut self) {
        self.close();
        self.store = Some(open(&self.path));
    }

    fn close(&mut self) {
        if let Some(store) = self.store.take() {
            store.sync().unwrap();
        }
    }

    fn turn(&mut self) {
        let turn = self.turns;
        self.turns += 1;
        if self.reopening && self.dice.below(90) == 0 {
            self.reopen();
        }
        let store = self.store.as_ref().unwrap();
        let at = self.dice.below(self.sides.len());
        if self.branching && self.sides.len() < 5 && !self.sides[at].earlier.is_empty() && self.dice.below(40) == 0 {
            let (sequence, view) = {
                let earlier = &self.sides[at].earlier;
                earlier[self.dice.below(earlier.len())].clone()
            };
            let name = format!("side {turn}");
            let made = store.create_branch_at(&name, &self.sides[at].name, sequence).unwrap();
            self.sides.push(Side { branch: made.id, name, view, earlier: Vec::new() });
            return;
        }
        let side = &mut self.sides[at];
        for _ in 0..self.dice.below(3) {
            let new = log_texts(store, &mut self.dice, &self.known, side.branch, self.most, self.edits);
            self.known.extend(new.iter().cloned());
            for said in new {
                match self.dice.below(12) {
                    // Logged and never sent, sent twice, and only its start sent.
                    0 => {}
                    1 => side.view.extend([said.clone(), said]),
                    2 => side.view.push(Said { text: format!("{} (cut)", &said.text[..said.text.len() / 3]), from: None }),
                    _ => side.view.push(said),
                }
            }
        }
        if self.known.len() > 200 {
            self.known.drain(..100);
        }
        while side.view.len() > self.keep {
            side.view.remove(0);
        }
        let len = side.view.len();
        if len > 3 {
            match self.dice.below(16) {
                0 => drop(side.view.remove(self.dice.below(len))),
                1 => {
                    let (a, b) = (self.dice.below(len), self.dice.below(len));
                    side.view.swap(a, b);
                }
                2 => {
                    let old: Vec<Said> = side.view.drain(..len / 2).collect();
                    let parts: Vec<&str> = old.iter().map(|said| &said.text[said.text.len() / 4..said.text.len() * 2 / 3]).collect();
                    side.view.insert(0, Said { text: format!("Summary: {}", parts.join(" ... ")), from: None });
                }
                3 => side.view.insert(0, self.known[self.dice.below(self.known.len())].clone()),
                _ => {}
            }
        }
        let state = ["body", "body", "body", "other body"][self.dice.below(4)];
        let value = as_body(state, &side.view);
        let record = store.update_state_on(side.branch, state, StateOperation::Set(value.clone())).unwrap();
        side.earlier.push((record.sequence, side.view.clone()));
        self.views.push(side.view.iter().filter_map(|said| said.from).collect());
        self.bodies.push(Written { branch: side.branch, state, record: record.id, sequence: record.sequence, value });
    }

    fn turns(&mut self, turns: usize) {
        (0..turns).for_each(|_| self.turn());
    }
}

/// How the log holds a body.
struct Made {
    prev: Option<u64>,
    /// Copies nothing, so a read ends with it.
    alone: bool,
    /// Alone, and due to be whole: its count of patches starts again.
    anew: bool,
    whole: bool,
    names: Vec<(u64, u32, u64, u64)>,
}

#[derive(Default)]
struct Holds {
    bodies: BTreeMap<u64, Made>,
    entries: HashMap<u64, Vec<Vec<u8>>>,
    places: HashMap<u64, u64>,
}

impl Holds {
    /// The bodies that a read of `body` goes through, itself first.
    fn chain(&self, body: u64) -> Vec<u64> {
        let mut chain = vec![body];
        while let Some(prev) = self.bodies[chain.last().unwrap()].prev.filter(|_| !self.bodies[chain.last().unwrap()].alone) {
            chain.push(prev);
        }
        chain
    }

    fn counts(&self) -> [usize; 5] {
        let count = |is: &dyn Fn(&Made) -> bool| self.bodies.values().filter(|made| is(made)).count();
        [
            count(&|made: &Made| !made.alone),
            count(&|made: &Made| made.alone && !made.anew),
            count(&|made: &Made| made.anew && !made.whole),
            count(&|made: &Made| made.whole),
            self.bodies.values().map(|made| made.names.len()).sum(),
        ]
    }
}

/// Whether this version keeps a name only where the value has most of every entry of that record.
fn every_entry() -> bool {
    std::env::var("EVERY_ENTRY").is_ok_and(|value| value == "1")
}

/// How many places these ranges cover.
fn covered(mut ranges: Vec<(u64, u64)>) -> u64 {
    ranges.sort_unstable();
    let (mut sum, mut end) = (0, 0);
    for (from, to) in ranges {
        sum += to.max(end) - from.max(end).min(to.max(end));
        end = end.max(to);
    }
    sum
}

/// Read the log as it stands, and check that every name leads to an earlier message's bytes, and that a value made anew names
/// only what it has most of.
fn look(path: &Path, what: &str) -> Holds {
    let log = RecordLog::open_to_read(&path.join("records.log")).unwrap();
    let mut holds = Holds::default();
    let mut ids = HashMap::new();
    for read in log.iter() {
        let (offset, record) = read.unwrap();
        let id = record.id.0;
        ids.insert(offset, id);
        let update = (record.record_type == "state_update").then(|| StateUpdateRecord::decode(&record).unwrap());
        if let Some(update) = update.filter(|update| update.state_id.ends_with("body")) {
            let prev = update.prev_update_offset.map(|at| ids[&at]);
            let made = match &update.operation {
                StateOperation::Set(_) => Made { prev, alone: true, anew: true, whole: true, names: Vec::new() },
                StateOperation::Patch(patch) => {
                    let alone = !patch.steps.iter().any(|step| matches!(step, PatchStep::Copy(..)));
                    let names = patch.steps.iter().filter_map(|step| match step {
                        PatchStep::From { record, item, at, len } => Some((record.0, *item, *at, *len)),
                        _ => None,
                    });
                    Made { prev, alone, anew: alone && patch.patches == 0, whole: false, names: names.collect() }
                }
                _ => panic!("{what}: record {id} of a body is something else"),
            };
            let mut taken: HashMap<(u64, u32), Vec<(u64, u64)>> = HashMap::new();
            for &(from, item, at, len) in &made.names {
                let entry = holds.entries.get(&from).and_then(|items| items.get(item as usize));
                let entry = entry.unwrap_or_else(|| panic!("{what}: record {id} names item {item} of record {from}, not brought before it"));
                assert!(from < id && at + len <= entry.len() as u64, "{what}: record {id} names more than record {from} brought");
                taken.entry((from, item)).or_default().push((at, at + len));
            }
            if made.anew && every_entry() {
                // It has to have most of what else that record brought too.
                let records: BTreeSet<u64> = taken.keys().map(|(from, _)| *from).collect();
                for from in records {
                    for (item, _) in (0u32..).zip(&holds.entries[&from]).filter(|(_, entry)| !entry.is_empty()) {
                        taken.entry((from, item)).or_default();
                    }
                }
            }
            for ((from, item), taken) in taken.into_iter().filter(|_| made.anew) {
                let len = holds.entries[&from][item as usize].len() as u64;
                let taken = covered(taken);
                assert!(taken * 2 > len, "{what}: record {id}, made anew, names {taken} of {len} bytes of record {from}");
            }
            holds.bodies.insert(id, made);
        }
        if let Some(items) = patch::brought(&record) {
            holds.entries.insert(id, items);
        }
        holds.places.insert(id, offset);
    }
    holds
}

fn add(sum: &mut [usize; 5], more: [usize; 5]) {
    sum.iter_mut().zip(more).for_each(|(sum, more)| *sum += more);
}

fn said_of(sum: [usize; 5]) -> String {
    let [patches, new, anew, whole, names] = sum;
    format!("{patches} patches, {new} that happen to copy nothing, {anew} made anew of names, {whole} whole, {names} names")
}

#[test]
fn names_random_talks_read_right_and_go_there_and_back() {
    let mut sum = [0; 5];
    let mut sizes = [0u64; 3];
    for seed in 900..932u64 {
        let dir = tempfile::TempDir::new().unwrap();
        let [path, whole, back, again] = ["store", "whole", "back", "again"].map(|name| dir.path().join(name));
        let (most, keep, turns) = [(900, 12, 500), (300, 40, 600), (3_000, 6, 400), (400_000, 4, 60)][seed as usize % 4];
        let mut talk = Talk::new(&path, seed, most, keep);
        talk.turns(turns);
        let what = format!("seed {seed}");
        {
            let store = talk.store.as_ref().unwrap();
            expect_all(store, &talk.bodies, &format!("{what}, live"));
            // What a subscriber or a reader of changes gets says nothing of places in the log.
            for body in talk.bodies.iter().step_by(7) {
                match store.get_state_update(body.record).unwrap().unwrap().operation {
                    StateOperation::Set(value) => assert!(value == body.value, "{what}: the change in record {}", body.record.0),
                    StateOperation::Patch(patch) => assert!(!patch.steps.iter().any(|step| matches!(step, PatchStep::From { .. }))),
                    _ => panic!("{what}: another operation"),
                }
            }
            // A branch goes. What it brought may be named elsewhere.
            if talk.sides.len() > 2 {
                let at = 1 + talk.dice.below(talk.sides.len() - 1);
                if store.delete_branch(&talk.sides[at].name).is_ok() {
                    let gone = talk.sides.remove(at).branch;
                    let mut keep = talk.bodies.iter().map(|body| body.branch != gone).collect::<Vec<_>>().into_iter();
                    talk.bodies.retain(|_| keep.next().unwrap());
                    talk.views.clear();
                }
            }
        }
        talk.close();
        add(&mut sum, look(&path, &what).counts());
        all_right(&path, &talk.bodies, &format!("{what}, opened again"));
        heads_right(&path, &talk.bodies, &format!("{what}, opened again"));
        convert(&path, &whole, Form::Whole).unwrap();
        assert_eq!(look(&whole, &what).counts()[..3], [0, 0, 0], "{what}: all whole");
        convert(&whole, &back, Form::Patches(Limits::default())).unwrap();
        convert(&path, &again, Form::Patches(Limits { times: 3, patches: 7 })).unwrap();
        for (to, how) in [(&whole, "whole"), (&back, "whole and back"), (&again, "copied with its names")] {
            all_right(to, &talk.bodies, &format!("{what}, {how}"));
            heads_right(to, &talk.bodies, &format!("{what}, {how}"));
        }
        let len = |path: &Path| fs::metadata(path.join("records.log")).unwrap().len();
        [&path, &whole, &back].into_iter().zip(&mut sizes).for_each(|(path, sum)| *sum += len(path));
        // The copy goes on.
        talk.path = again.clone();
        talk.reopen();
        talk.turns(60);
        talk.close();
        look(&again, &format!("{what}, gone on"));
        all_right(&again, &talk.bodies, &format!("{what}, gone on after the copy"));
    }
    println!("ATTACK talks: {}; bytes of the logs with names, whole, and as patches with text: {sizes:?}", said_of(sum));
    assert!(sum[2] > 100, "values made anew of names: {}", said_of(sum));
}

/// How much of `entry` stands in `value`, in pieces of 64 bytes, and a piece at each end for what those miss.
fn share(entry: &[u8], value: &[u8]) -> f64 {
    let has = |piece: &&[u8]| value.windows(piece.len()).any(|part| part[0] == piece[0] && part == *piece);
    let found: usize = entry.chunks(64).filter(has).map(<[u8]>::len).sum();
    if found == 0 { 0.0 } else { (found + 128) as f64 / entry.len() as f64 }
}

fn flip(path: &Path, at: u64) {
    use std::os::unix::fs::FileExt;
    let file = fs::OpenOptions::new().read(true).write(true).open(path.join("records.log")).unwrap();
    let mut byte = [0];
    file.read_exact_at(&mut byte, at).unwrap();
    file.write_all_at(&[byte[0] ^ 1], at).unwrap();
}

/// Where the log has a byte of this item, which is ASCII.
fn place_in(path: &Path, holds: &Holds, record: u64, item: usize, dice: &mut Dice) -> Option<u64> {
    let entry = &holds.entries[&record][item];
    let start = holds.places[&record] as usize;
    let bytes = fs::read(path.join("records.log")).unwrap();
    let at = bytes[start..].windows(entry.len().max(1)).position(|part| part == &entry[..])?;
    Some((start + at + dice.below(entry.len())) as u64)
}

#[derive(Default)]
struct Reached {
    right: usize,
    /// Bodies by how the damaged text bears on them, and the most of them after one damage.
    lost: BTreeMap<&'static str, (usize, usize)>,
    /// Read, though a record on their way is damaged.
    hidden: usize,
    damages: usize,
}

/// Read every body after damage to `item` of `record`, and say of each lost one why it is.
fn judge(store: &Store, holds: &Holds, talk: &Talk, record: u64, item: usize, what: &str, reached: &mut Reached) {
    let values: HashMap<u64, &[u8]> = talk.bodies.iter().map(|body| (body.record.0, &body.value[..])).collect();
    let items = &holds.entries[&record];
    let mut shares: HashMap<(usize, u64), bool> = HashMap::new();
    let mut lost: BTreeMap<&'static str, usize> = BTreeMap::new();
    for (body, view) in talk.bodies.iter().zip(&talk.views) {
        let id = body.record.0;
        let chain = holds.chain(id);
        let named = chain.iter().any(|id| holds.bodies[id].names.iter().any(|name| name.0 == record));
        let read = store.get_state_at_record_on(body.branch, body.state, body.record);
        match read {
            Ok(value) => {
                assert!(value == body.value, "{what}: WRONG VALUE at record {id}");
                reached.right += 1;
                reached.hidden += usize::from(named);
                continue;
            }
            Err(error) => assert!(named, "{what}: record {id} is lost and names nothing of record {record}: {error}"),
        }
        let mut has = |item: usize, id: u64| *shares.entry((item, id)).or_insert_with(|| share(&items[item], values[&id]) > 0.5);
        let any = |is: &mut dyn FnMut(u64) -> bool| chain.iter().any(|id| is(*id));
        let others: Vec<usize> = (0..items.len()).filter(|other| *other != item).collect();
        let why = if has(item, id) && !view.contains(&(record, item as u32)) {
            "has the text, though the app has it from another record"
        } else if has(item, id) {
            "has the text"
        } else if any(&mut |id| has(item, id)) {
            "had the text a while ago"
        } else if others.iter().any(|other| has(*other, id)) {
            "never had it lately, but has another text of its record"
        } else if any(&mut |id| others.iter().any(|other| has(*other, id))) {
            "never had it lately, but had another text of its record a while ago"
        } else {
            assert!(!holds.bodies[&id].anew, "{what}: REACHES FURTHER: record {id}, made anew, has next to nothing of record {record}");
            "has or had only a little of it"
        };
        *lost.entry(why).or_default() += 1;
        if every_entry() && holds.bodies[&id].anew {
            assert!(has(item, id), "{what}: REACHES FURTHER: record {id}, made anew, lacks most of the damaged text of record {record}");
        }
    }
    for (why, count) in lost {
        let (all, most) = reached.lost.entry(why).or_default();
        (*all, *most) = (*all + count, (*most).max(count));
    }
    reached.damages += 1;
}

#[test]
fn names_damage_to_a_text_ends_where_it_is_promised() {
    let mut reached = Reached::default();
    let mut sum = [0; 5];
    for seed in 950..962u64 {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("store");
        let (most, keep) = [(900, 12), (500, 25), (2_000, 6)][seed as usize % 3];
        let mut talk = Talk::new(&path, seed, most, keep);
        talk.turns(500);
        talk.close();
        let what = format!("seed {seed}");
        let holds = look(&path, &what);
        add(&mut sum, holds.counts());
        let named: BTreeSet<u64> = holds.bodies.values().flat_map(|made| made.names.iter().map(|name| name.0)).collect();
        let named: Vec<u64> = named.into_iter().collect();
        let mut dice = Dice(seed * 31);
        for n in 0..25 {
            let record = named[dice.below(named.len())];
            let item = dice.below(holds.entries[&record].len());
            let hurt = dir.path().join(format!("hurt {n}"));
            copy_all(&path, &hurt);
            let Some(at) = place_in(&hurt, &holds, record, item, &mut dice) else { continue };
            // Opened before, as the open would find the damage and refuse the store.
            let store = open(&hurt);
            flip(&hurt, at);
            judge(&store, &holds, &talk, record, item, &format!("{what}, item {item} of record {record}"), &mut reached);
        }
    }
    let Reached { right, lost, hidden, damages } = reached;
    println!("ATTACK reach: {}; {damages} damaged texts, {right} reads right, {hidden} of them on a damaged way", said_of(sum));
    lost.iter().for_each(|(why, (all, most))| println!("ATTACK reach, lost: {why}: {all} bodies, at most {most} by one damage"));
    assert!(damages > 200 && !lost.is_empty());
}

/// Two messages are logged, the next body has both, and all later ones only the second. Then the first is damaged. That may reach
/// the bodies up to the next value made anew, and none after it.
#[test]
fn names_damage_to_a_message_that_left_and_the_one_logged_with_it() {
    let mut further = Vec::new();
    for (batch, first) in [(false, "longer"), (false, "shorter"), (true, "longer"), (true, "shorter")] {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("store");
        let mut talk = Talk::new(&path, 77, 900, 1);
        let mut dice = Dice(78);
        let long = |dice: &mut Dice, parts: usize| (0..parts).map(|_| dice.text(300)).collect::<String>() + &"x".repeat(200);
        let gone = long(&mut dice, if first == "longer" { 12 } else { 1 });
        let kept = long(&mut dice, 5);
        assert_eq!(gone.len() > kept.len(), first == "longer", "the premise");
        let store = talk.store.as_ref().unwrap();
        let branch = talk.sides[0].branch;
        let set = |texts: &[&String], bodies: &mut Vec<Written>| {
            let view: Vec<Said> = texts.iter().map(|text| Said { text: text.to_string(), from: None }).collect();
            let value = as_body("body", &view);
            let record = store.update_state("body", StateOperation::Set(value.clone())).unwrap();
            bodies.push(Written { branch, state: "body", record: record.id, sequence: record.sequence, value });
        };
        let mut bodies = Vec::new();
        set(&[], &mut bodies);
        if batch {
            store.update_state("places", StateOperation::AppendMany(vec![quoted(&gone), quoted(&kept)])).unwrap();
        } else {
            store.update_state("places", StateOperation::Append(quoted(&gone))).unwrap();
            store.update_state("places", StateOperation::Append(quoted(&kept))).unwrap();
        }
        set(&[&gone, &kept], &mut bodies);
        for _ in 0..700 {
            let new = long(&mut dice, 4);
            store.update_state("places", StateOperation::Append(quoted(&new))).unwrap();
            set(&[&kept, &new], &mut bodies);
        }
        store.sync().unwrap();
        let bytes = fs::read(path.join("records.log")).unwrap();
        let at = bytes.windows(gone.len()).position(|part| part == gone.as_bytes()).unwrap() as u64 + 100;
        flip(&path, at);
        let is_lost = |body: &Written| match store.get_state_at_record("body", body.record) {
            Ok(value) => {
                assert!(value == body.value, "WRONG VALUE");
                false
            }
            Err(_) => true,
        };
        let lost: Vec<usize> = (0..bodies.len()).filter(|n| is_lost(&bodies[*n])).collect();
        flip(&path, at);
        talk.close();
        let holds = look(&path, "beside");
        let anew: Vec<usize> = (2..bodies.len()).filter(|n| holds.bodies[&bodies[*n].record.0].anew).collect();
        let what = format!("logged {}, the damaged message is the {first} one", if batch { "in one record" } else { "in a record each" });
        println!(
            "ATTACK beside: {what}: of {} bodies only number 1 has it; {} are lost, from {:?} to {:?}; made anew: {anew:?}; {}",
            bodies.len(),
            lost.len(),
            lost.first(),
            lost.last(),
            said_of(holds.counts())
        );
        assert!(!lost.is_empty() && !anew.is_empty(), "the premise: {what}");
        if lost.iter().any(|n| *n >= anew[0]) {
            further.push(what);
        }
    }
    assert!(further.is_empty(), "the damage goes on after a value made anew: {further:#?}");
}

#[test]
fn names_damage_that_is_there_while_bodies_are_written() {
    let (mut after, mut before, mut lost, mut ends) = (0, 0, 0, 0);
    for seed in 970..982u64 {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("store");
        let (most, keep) = [(900, 12), (500, 25)][seed as usize % 2];
        let mut talk = Talk::new(&path, seed, most, keep);
        talk.turns(300);
        talk.store.as_ref().unwrap().sync().unwrap();
        (talk.branching, talk.reopening, talk.edits) = (false, false, false);
        let what = format!("seed {seed}");
        let holds = look(&path, &what);
        // Something that one of the newest bodies names.
        let recent: Vec<u64> = talk.bodies.iter().rev().take(20).flat_map(|body| &holds.bodies[&body.record.0].names).map(|name| name.0).collect();
        let mut dice = Dice(seed * 17);
        let record = recent[dice.below(recent.len())];
        let item = dice.below(holds.entries[&record].len());
        let Some(at) = place_in(&path, &holds, record, item, &mut dice) else { continue };
        flip(&path, at);
        let damaged = talk.bodies.last().unwrap().record.0;
        talk.turns(400);
        let store = talk.store.as_ref().unwrap();
        store.sync().unwrap();
        let reads: Vec<bool> = talk
            .bodies
            .iter()
            .map(|body| match store.get_state_at_record_on(body.branch, body.state, body.record) {
                Ok(value) => {
                    assert!(value == body.value, "{what}: WRONG VALUE at record {}", body.record.0);
                    true
                }
                Err(_) => false,
            })
            .collect();
        // Undamaged again, to read how each body is held.
        flip(&path, at);
        let holds = look(&path, &what);
        let mut ended: std::collections::HashSet<(BranchId, &str)> = Default::default();
        for (body, right) in talk.bodies.iter().zip(reads) {
            let line = (body.branch, body.state);
            if body.record.0 > damaged && holds.bodies[&body.record.0].anew {
                ends += usize::from(ended.insert(line));
            }
            assert!(right || !ended.contains(&line), "{what}: record {} is lost after a value that was read back", body.record.0);
            let count = if right { if body.record.0 > damaged { &mut after } else { &mut before } } else { &mut lost };
            *count += 1;
        }
        talk.close();
        all_right(&path, &talk.bodies, &format!("{what}, the damage mended"));
    }
    println!("ATTACK written over damage: {before} earlier and {after} later bodies read right, {lost} lost, {ends} lines ended it with a value made anew");
}

/// Log messages and bodies that have them, in a store that lost its end.
fn talk_on(store: &Store, dice: &mut Dice, left: &mut Vec<Written>, turns: usize) {
    let branch = store.current_branch().id;
    for _ in 0..turns {
        let state = ["body", "other body"][dice.below(2)];
        let mut value = store.get_state_on(branch, state).unwrap().unwrap_or_default();
        for _ in 0..1 + dice.below(2) {
            let text = dice.text(900);
            store.update_state_on(branch, "places", StateOperation::Append(quoted(&text))).unwrap();
            value.extend_from_slice(text.as_bytes());
        }
        if value.len() > 8_000 {
            value.drain(..3_000);
        }
        let record = store.update_state_on(branch, state, StateOperation::Set(value.clone())).unwrap();
        left.push(Written { branch, state, record: record.id, sequence: record.sequence, value });
    }
}

#[test]
fn names_a_log_that_lost_its_end_reads_right_up_to_the_cut() {
    let (mut cuts, mut kept, mut between, mut added) = (0, 0, 0, 0);
    let mut sum = [0; 5];
    for seed in 1_000..1_005u64 {
        let dir = tempfile::TempDir::new().unwrap();
        let [path, saved] = ["store", "saved"].map(|name| dir.path().join(name));
        let mut talk = Talk::new(&path, seed, 900, 12);
        talk.turns(250);
        talk.store.as_ref().unwrap().checkpoint().unwrap();
        copy_all(&path, &saved);
        let from = fs::metadata(saved.join("records.log")).unwrap().len();
        (talk.branching, talk.reopening) = (false, false);
        talk.turns(200);
        talk.close();
        let what = format!("seed {seed}");
        let holds = look(&path, &what);
        add(&mut sum, holds.counts());
        let bytes = fs::read(path.join("records.log")).unwrap();
        let mut starts: Vec<u64> = holds.places.values().copied().chain([bytes.len() as u64]).collect();
        starts.sort_unstable();
        // Where a body begins: a kill there falls between the messages and the body that names them.
        let first: Vec<u64> = holds.bodies.keys().map(|id| holds.places[id]).filter(|at| *at > from).collect();
        let mut dice = Dice(seed * 7);
        for n in 0..30 {
            let cut = match n % 3 {
                0 => first[dice.below(first.len())],
                1 => starts[starts.partition_point(|at| *at <= from)..][dice.below(20)],
                _ => from + dice.below(bytes.len() - from as usize) as u64,
            };
            between += usize::from(first.contains(&cut));
            let hurt = dir.path().join(format!("cut {n}"));
            copy_all(&saved, &hurt);
            fs::write(hurt.join("records.log"), &bytes[..cut as usize]).unwrap();
            let end = |id: u64| starts[starts.partition_point(|at| *at <= holds.places[&id])];
            let mut left: Vec<Written> = talk
                .bodies
                .iter()
                .filter(|body| end(body.record.0) <= cut)
                .map(|body| Written { branch: body.branch, state: body.state, record: body.record, sequence: body.sequence, value: body.value.clone() })
                .collect();
            let what = format!("{what}, cut {n} at {cut}");
            let store = open(&hurt);
            expect_all(&store, &left, &what);
            (cuts, kept) = (cuts + 1, kept + left.len());
            let before = left.len();
            talk_on(&store, &mut dice, &mut left, 25);
            added += left.len() - before;
            expect_all(&store, &left, &format!("{what}, gone on"));
            store.sync().unwrap();
            drop(store);
            look(&hurt, &what);
            all_right(&hurt, &left, &format!("{what}, opened again"));
            heads_right(&hurt, &left, &format!("{what}, opened again"));
        }
    }
    println!("ATTACK lost ends: {}; {cuts} cuts, {between} of them right before a body; {kept} bodies before them right, {added} written afterwards", said_of(sum));
}

#[test]
fn names_many_writers_readers_and_branches_at_once() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    const STATES: [&str; 6] = ["0 body", "1 body", "2 body", "3 body", "shared body", "shared body"];
    let dir = tempfile::TempDir::new().unwrap();
    let [path, whole] = ["store", "whole"].map(|name| dir.path().join(name));
    let store = open(&path);
    for id in STATES.iter().take(5) {
        store.register_state(StateRegistration { id: id.to_string(), strategy: StateStrategy::PatchFromLog, initial_value: None }).unwrap();
    }
    store.register_state(StateRegistration { id: "places".into(), strategy: StateStrategy::List, initial_value: None }).unwrap();
    let mut dice = Dice(6_999);
    let same: Vec<String> = (0..20).map(|_| dice.text(900)).collect();
    let written = std::sync::Mutex::new(Vec::<Written>::new());
    let (running, read) = (AtomicUsize::new(6), AtomicUsize::new(0));
    let began = Instant::now();
    std::thread::scope(|scope| {
        for agent in 0..6usize {
            let (store, same, written, running) = (&store, &same, &written, &running);
            scope.spawn(move || {
                let mut dice = Dice(7_000 + agent as u64);
                let state = STATES[agent];
                let mut branch = store.current_branch();
                let mut view: Vec<Said> = Vec::new();
                let mut earlier: Vec<(Sequence, Vec<Said>)> = Vec::new();
                for n in 0..200 {
                    if agent % 3 == 1 && n % 40 == 39 {
                        let (at, then) = earlier[dice.below(earlier.len())].clone();
                        branch = store.create_branch_at(&format!("agent {agent}, turn {n}"), &branch.name, at).unwrap();
                        view = then;
                        earlier.clear();
                    }
                    for _ in 0..1 + dice.below(2) {
                        let most = if agent == 3 { 60_000 } else { 900 };
                        let text = if dice.below(4) == 0 { same[dice.below(same.len())].clone() } else { dice.text(most) };
                        store.update_state_on(branch.id, "places", StateOperation::Append(quoted(&text))).unwrap();
                        view.push(Said { text, from: None });
                    }
                    view.drain(..view.len().saturating_sub(8));
                    let value = as_body(state, &view);
                    let record = store.update_state_on(branch.id, state, StateOperation::Set(value.clone())).unwrap();
                    earlier.push((record.sequence, view.clone()));
                    written.lock().unwrap().push(Written { branch: branch.id, state, record: record.id, sequence: record.sequence, value });
                }
                running.fetch_sub(1, Ordering::SeqCst);
            });
        }
        for reader in 0..2u64 {
            let (store, written, running, read) = (&store, &written, &running, &read);
            scope.spawn(move || {
                let mut dice = Dice(8_000 + reader);
                // A writer that panics never counts itself out.
                while running.load(Ordering::SeqCst) > 0 && began.elapsed().as_secs() < 100 {
                    let body = {
                        let all = written.lock().unwrap();
                        if all.is_empty() {
                            continue;
                        }
                        let body = &all[all.len() - 1 - dice.below(all.len().min(200))];
                        Written { branch: body.branch, state: body.state, record: body.record, sequence: body.sequence, value: body.value.clone() }
                    };
                    let value = store.get_state_at_record_on(body.branch, body.state, body.record).unwrap();
                    assert!(value == body.value, "record {} of {}, read while others write", body.record.0, body.state);
                    read.fetch_add(1, Ordering::SeqCst);
                }
            });
        }
    });
    let took = began.elapsed().as_secs_f64();
    let written = written.into_inner().unwrap();
    expect_all(&store, &written, "live");
    store.sync().unwrap();
    drop(store);
    let holds = look(&path, "many writers");
    all_right(&path, &written, "opened again");
    heads_right(&path, &written, "opened again");
    convert(&path, &whole, Form::Whole).unwrap();
    all_right(&whole, &written, "converted");
    println!(
        "ATTACK many at once: {} bodies by 6 writers in {took:.1} s, {} reads meanwhile, all right; {}",
        written.len(),
        read.load(Ordering::SeqCst),
        said_of(holds.counts())
    );
}

/// The log's last mebibyte begins anywhere in or beside the record of a message, and right behind it there is something that can
/// look like a record.
#[test]
fn names_at_the_edge_of_what_is_looked_at() {
    const WINDOW: u64 = 1 << 20;
    let dir = tempfile::TempDir::new().unwrap();
    let [path, foreign] = ["store", "foreign"].map(|name| dir.path().join(name));
    // Another store with the same IDs and other texts.
    let mut talk = Talk::new(&foreign, 1_100, 900, 12);
    (talk.branching, talk.reopening) = (false, false);
    talk.turns(150);
    talk.close();
    let foreign_log = fs::read(foreign.join("records.log")).unwrap();
    let foreign_texts: Vec<String> = talk.known.iter().map(|said| said.text.clone()).filter(|text| text.len() > 300).collect();

    let store = open(&path);
    for (id, strategy) in [("body", StateStrategy::PatchFromLog), ("places", StateStrategy::List)] {
        store.register_state(StateRegistration { id: id.into(), strategy, initial_value: None }).unwrap();
    }
    let branch = store.current_branch().id;
    let size = || fs::metadata(path.join("records.log")).unwrap().len();
    let mut dice = Dice(1_101);
    // Some records of its own first, so that its IDs reach those of the other.
    for _ in 0..600 {
        store.append(RecordInput::raw("message", quoted(&dice.text(300)))).unwrap();
    }
    let start = size();
    store.append(RecordInput::raw("filler", vec![7; 10])).unwrap();
    let around = size() - start - 10;
    let (mut bodies, mut view) = (Vec::new(), Vec::<Said>::new());
    let mut table: BTreeMap<&str, (usize, usize, f64)> = BTreeMap::new();
    let (mut whole, mut broken) = (0, Vec::<String>::new());
    let value = as_body("body", &[]);
    let record = store.update_state("body", StateOperation::Set(value.clone())).unwrap();
    bodies.push(Written { branch, state: "body", record: record.id, sequence: record.sequence, value });
    for kind in ["noise", "zeros", "magic", "this log", "another log", "long heads"] {
        for edge in [-1i64, 0, 1, 4, 39, 45, 60, 300, 700, 5_000] {
            let texts: Vec<String> = (0..2).map(|_| format!("{}{}", dice.text(600), "y".repeat(400))).collect();
            let start = size();
            if dice.below(2) == 0 {
                store.append(RecordInput::raw("message", quoted(&texts[0]))).unwrap();
                store.append(RecordInput::raw("message", quoted(&texts[1]))).unwrap();
            } else {
                store.update_state("places", StateOperation::AppendMany(texts.iter().map(|text| quoted(text)).collect())).unwrap();
            }
            let len = (start as i64 + edge) as u64 + WINDOW - size() - around;
            let len = len as usize;
            let filler: Vec<u8> = match kind {
                "noise" => (0..len / 8 + 1).flat_map(|_| dice.next().to_le_bytes()).take(len).collect(),
                "zeros" => vec![0; len],
                "magic" => b"REC\0".iter().copied().cycle().take(len).collect(),
                "this log" => fs::read(path.join("records.log")).unwrap().into_iter().rev().take(len).collect::<Vec<_>>().into_iter().rev().collect(),
                "another log" => foreign_log.iter().copied().cycle().take(len).collect(),
                _ => {
                    // Each asks for half a mebibyte of what follows.
                    let mut head = [&b"REC\0\x01\x01"[..], &[0; 34], &[2]].concat();
                    head.extend_from_slice(&500_000u32.to_le_bytes());
                    head.iter().copied().cycle().take(len).collect()
                }
            };
            store.append(RecordInput::raw("filler", filler)).unwrap();
            assert_eq!(size() as i64 - WINDOW as i64, start as i64 + edge, "{kind}: the window begins where it should");
            view.extend(texts.iter().map(|text| Said { text: text.clone(), from: None }));
            if kind == "another log" {
                view.push(Said { text: foreign_texts[dice.below(foreign_texts.len())].clone(), from: None });
            }
            view.drain(..view.len().saturating_sub(6));
            let value = as_body("body", &view);
            let before = size();
            let began = Instant::now();
            let record = store.update_state("body", StateOperation::Set(value.clone())).unwrap();
            let slow = began.elapsed().as_secs_f64();
            // What the record stores itself. Each text is longer than 400 bytes, and what stands around them is far less.
            let made = StateUpdateRecord::decode(&store.get_record(record.id).unwrap().unwrap()).unwrap().operation;
            let stored: Vec<usize> = match &made {
                StateOperation::Patch(made) => made.steps.iter().filter_map(|step| match step { PatchStep::Insert(text) => Some(text.len()), _ => None }).collect(),
                StateOperation::Set(value) => vec![value.len()],
                _ => panic!("ATTACK edge: another operation"),
            };
            let named = stored.iter().sum::<usize>() < 400;
            whole += usize::from(matches!(made, StateOperation::Set(_)));
            // Both records begin in the window, and nothing in it passes for a record of this store.
            if edge <= 0 && !named {
                println!("ATTACK edge: {kind}, {edge}: record of {} bytes, pieces stored: {stored:?}", size() - before);
                if kind != "another log" {
                    broken.push(format!("{kind}, {edge}"));
                }
            }
            bodies.push(Written { branch, state: "body", record: record.id, sequence: record.sequence, value });
            let row = table.entry(kind).or_default();
            *row = (row.0 + 1, row.1 + usize::from(named), row.2.max(slow));
        }
    }
    for (kind, (cases, named, slowest)) in &table {
        println!("ATTACK edge: {kind}: both texts named in {named} of {cases} cases, the slowest write of a body took {slowest:.3} s");
    }
    expect_all(&store, &bodies, "live");
    store.sync().unwrap();
    drop(store);
    look(&path, "edge");
    all_right(&path, &bodies, "opened again");
    println!("ATTACK edge: {} bodies all right, live and opened again, {whole} of them stored whole", bodies.len());
    assert!(broken.is_empty(), "ATTACK edge: a text in the window is stored again: {broken:?}");
}

/// Leaves a store with names for a release before them, which has to refuse it.
#[test]
fn names_leave_a_store() {
    let Ok(left) = std::env::var("LEFT") else { return };
    let path = Path::new(&left).join(if cfg!(debug_assertions) { "debug" } else { "store" });
    fs::create_dir_all(&left).unwrap();
    let mut talk = Talk::new(&path, 1_200, 900, 12);
    talk.turns(150);
    talk.close();
    println!("ATTACK left a store: {}", said_of(look(&path, "left").counts()));
}
