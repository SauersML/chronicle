//! A copy of a store in the other form: whole values as their differences and
//! whole lists as the places of their items, or every value whole, as releases
//! before that form read it.
//!
//! Every record is kept, with its ID, sequence, branch and time, so every
//! earlier moment of every state reads as before. What its checksum covers
//! goes with the form, and places in the log change: each update's link to the one before it, and the heads in
//! `state.bin`, which holds those of ended states again for the releases that
//! read whole values. The store that is copied is only read.
//!
//! A value can name a blob instead of holding its base64. While one of those
//! can't be read, no copy in either form is made, so there is no way back to
//! whole values either. `named_blobs` lists them. A blob's file from a backup,
//! or the same bytes stored again, is all it takes.

use crate::atomic_file::sync_directory_at;
use crate::blobs::BlobStorage;
use crate::branches::BranchManager;
use crate::error::{Result, StoreError};
use crate::records::RecordLog;
use crate::state::{list_copy, materialize_operations, patch, with_text, ChainWalk, StateManager};
use crate::store::{Lock, Store};
use crate::types::{
    Copied, Hash, Patch, PatchStep, PayloadEncoding, Record, RecordId, StateOperation, StateStrategy, StateUpdateRecord,
};
use parking_lot::Mutex;
use same_file::is_same_file;
use serde::de::IgnoredAny;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::ErrorKind;
use std::path::Path;
use std::sync::Arc;

pub use crate::state::patch::Limits;

/// The form of the copy.
#[derive(Clone, Copy, Debug)]
pub enum Form {
    /// Each `Set` that follows a whole value or a patch as a patch, within
    /// the limits, and each whole copy of a list as places.
    Patches(Limits),
    /// Each patch and each list of places as what it was made from.
    Whole,
}

#[derive(Clone, Debug, Default)]
pub struct Converted {
    /// Records that were in the copy before, from `copy_records` or from a run
    /// that stopped.
    pub found: u64,
    /// Records that this run copied.
    pub records: u64,
    /// How many of them changed their form.
    pub changed: u64,
    /// Whole copies of lists that this run left whole because their records
    /// are JSON, and the bytes of those records' payloads.
    pub lists_in_json: u64,
    pub lists_in_json_bytes: u64,
    /// Items that this run left in a copied list, and their bytes: the store
    /// had written them in other bytes there than in the record that brought
    /// them.
    pub respelled: u64,
    pub respelled_bytes: u64,
    pub log_before: u64,
    pub log_after: u64,
}

/// Where the copy holds the record at each offset of the store's log.
type Moved = HashMap<u64, u64>;

/// Copy the records that `from`'s log holds now to the directory `to`, for
/// `convert` to go on with. It takes no lock, so a process may go on writing
/// `from`, and `convert` then copies only what it wrote since.
pub fn copy_records(from: &Path, to: &Path, form: Form) -> Result<Converted> {
    known_features(from)?;
    let states = every_state(from)?;
    let _to = claim(to)?;
    copy_log(from, to, form, &states).map(|(done, ..)| done)
}

/// Make `to` a store with everything that `from` holds, which no process may
/// have open. Files under `blobs/` are linked where they can be. `to` has no
/// MANIFEST until it is complete and every record in it was compared with the
/// one it was made from, so nothing opens it before. A run that stopped goes
/// on where it was. Where the log lacks records that a sync had saved, it stops,
/// as only an open of `from` says what they were.
pub fn convert(from: &Path, to: &Path, form: Form) -> Result<Converted> {
    let _from = lock(from)?;
    let features = known_features(from)?;
    // Loading takes a missing one for that of a new store.
    for file in ["records.log", "state.bin", "branches.bin"].map(|name| from.join(name)) {
        fs::metadata(&file)
            .map_err(|error| std::io::Error::new(error.kind(), format!("{}: {error}", file.display())))?;
    }
    let branches = BranchManager::load(from.join("branches.bin"))?;
    let kept = StateManager::load(from.join("state.bin"))?;
    kept.refuse_mixed_files(branches.needed())?;
    let states = every_state(from)?;
    let _to = claim(to)?;
    let (done, moved, newest) = copy_log(from, to, form, &states).map_err(|error| with_lost_blobs(from, error))?;
    if let Some(held) = branches.held().filter(|held| held.newest > newest) {
        return Err(StoreError::Corruption(format!(
            "{} ends with record {newest}, but a sync had saved it as far as record {}: open the store, which says \
             what is missing, and copy it then",
            from.join("records.log").display(),
            held.newest
        )));
    }
    // Before the comparison, which reads the copy with its own.
    link_all(&from.join("blobs"), &to.join("blobs"))?;
    compare(from, to).map_err(|error| with_lost_blobs(from, error))?;
    let states = match form {
        Form::Patches(_) => kept,
        Form::Whole => states,
    };
    states.save_moved(&to.join("state.bin"), &moved, matches!(form, Form::Whole))?;
    branches.save_at(to.join("branches.bin"))?;
    sync_directory_at(to)?;
    let features = match form {
        Form::Patches(_) => features | Store::CONVERTED,
        Form::Whole => features & Store::WHOLE,
    };
    if features == 0 {
        Store::write_manifest(to)?;
    } else {
        Store::write_manifest_features(to, features)?;
    }
    Ok(done)
}

/// The features that `store` names, where a copy keeps what each stands for.
fn known_features(store: &Path) -> Result<u64> {
    let features = Store::verify_manifest(store)?;
    match features & !Store::CONVERTIBLE {
        0 => Ok(features),
        other => Err(StoreError::InvalidOperation(format!(
            "the store uses format features that a copy wouldn't keep (bits {other:#x})"
        ))),
    }
}

/// The states of `store`, with those that ended.
fn every_state(store: &Path) -> Result<StateManager> {
    StateManager::load(store.join("state.bin"))?.with_ended(|| {
        let log = RecordLog::open_to_read(&store.join("records.log"))?;
        let mut places = HashMap::new();
        let mut at = 0;
        while at < log.size() {
            let (head, end) = log.head_at(at)?;
            places.insert(id_in(&head), at);
            at = end;
        }
        log.find_with(move |id| Ok(places.get(&id).copied()));
        Ok(Arc::new(log))
    })
}

fn id_in(head: &[u8; 38]) -> RecordId {
    RecordId(u64::from_le_bytes(head[6..14].try_into().expect("eight bytes")))
}

/// Lock a store as `Store::open` does. A copy that nothing opened yet has no
/// such file.
fn lock(store: &Path) -> Result<Lock> {
    let file = OpenOptions::new().read(true).write(true).create(true).truncate(false).open(store.join("LOCK"))?;
    Lock::take(file).map_err(|_| StoreError::Locked)
}

/// Lock `to` for a copy, and make it in the folder above where it is missing.
fn claim(to: &Path) -> Result<Lock> {
    match fs::create_dir(to) {
        Err(error) if error.kind() != ErrorKind::AlreadyExists => return Err(error.into()),
        _ => sync_directory_at(to.parent().filter(|above| !above.as_os_str().is_empty()).unwrap_or(Path::new(".")))?,
    }
    let lock = lock(to)?;
    // Only now, as another run may have finished a store here until then.
    if to.join("MANIFEST").exists() {
        return Err(StoreError::InvalidOperation(format!("{} is a store already", to.display())));
    }
    Ok(lock)
}

/// What was copied, where to, and the highest ID in `from`'s log.
fn copy_log(from: &Path, to: &Path, form: Form, states: &StateManager) -> Result<(Converted, Moved, u64)> {
    let source = Arc::new(RecordLog::open_to_read(&from.join("records.log"))?);
    let copy = Arc::new(RecordLog::open_with_sync_interval(to.join("records.log"), u64::MAX)?);
    // The copy gets its own once its log is there.
    read_blobs(from, &source)?;
    read_blobs(from, &copy)?;
    let sealed = matches!(form, Form::Patches(_));
    if copy.size() > 0 && copy.is_sealed(copy.size()) != sealed {
        return Err(StoreError::InvalidOperation(format!(
            "{} holds a part of a copy in the other form: copy to an empty directory",
            to.display()
        )));
    }
    if sealed {
        copy.seal();
    }
    let mut done = Converted { log_before: source.size(), ..Converted::default() };
    let mut moved = Moved::new();
    let mut old = Values::new(&source);
    let mut new = Values::new(&copy);
    let (mut next, mut at) = (0, 0);
    while at < copy.size() {
        if next == source.size() {
            return Err(StoreError::InvalidOperation(format!(
                "{} holds more records than {}, which lost its last ones since: copy to an empty directory",
                to.display(),
                from.display()
            )));
        }
        let (head, end) = source.head_at(next)?;
        let (copied, copy_end) = copy.head_at(at)?;
        // All but the flags, which say what the checksum covers.
        if head[..5] != copied[..5] || head[6..] != copied[6..] {
            return Err(differs(next));
        }
        moved.insert(next, at);
        let id = id_in(&head);
        old.places.lock().insert(id, next);
        new.places.lock().insert(id, at);
        done.found += 1;
        (next, at) = (end, copy_end);
    }
    // Lists and trees have snapshots of their own.
    let is_table = |id: &str| {
        states.get_strategy(id).is_some_and(|strategy| strategy.is_patched() || matches!(strategy, StateStrategy::Snapshot))
    };
    let is_list_copy = |update: &StateUpdateRecord| {
        states.get_strategy(&update.state_id).is_some_and(|strategy| strategy.is_list())
            && matches!(
                update.operation,
                StateOperation::Set(_) | StateOperation::Snapshot(_) | StateOperation::DeltaSnapshot(_)
            )
    };
    let mut reads = source.iter_from(next).peekable();
    while let Some(read) = reads.next() {
        let (offset, mut record) = read?;
        // The copy would give it a checksum that fits. Zeros behind it read as
        // a damaged record.
        if record.payload.is_empty() && !matches!(reads.peek(), Some(Ok(_))) && source.is_front(offset)? {
            return Err(StoreError::InvalidFormat(format!(
                "the last record of {} is the front of one, as a power cut leaves it: open the store, which cuts it \
                 off, and copy it then",
                from.display()
            )));
        }
        done.records += 1;
        if let Some(mut update) = update_of(&record) {
            // Releases before 0.5 let a caller append a record of this type
            // that names any offset.
            let prev = update.prev_update_offset;
            if prev.is_none_or(|prev| moved.contains_key(&prev)) {
                let was_list = matches!(update.operation, StateOperation::List(_));
                // A patch names what other records brought by their IDs, which
                // the copy keeps.
                if was_list || matches!(form, Form::Whole) {
                    update.operation = with_text(&source, &record, offset, update.operation)?;
                }
                let changed = match form {
                    // A list of places is read from MessagePack alone, and a
                    // record keeps its encoding.
                    Form::Patches(_) if !is_table(&update.state_id) => {
                        let list = match record.encoding {
                            PayloadEncoding::MessagePack => {
                                list_copy(&copy, prev.map(|prev| moved[&prev]), &update.operation)?
                            }
                            _ => {
                                if prev.is_some() && is_list_copy(&update) {
                                    done.lists_in_json += 1;
                                    done.lists_in_json_bytes += record.payload.len() as u64;
                                }
                                None
                            }
                        };
                        if let Some(StateOperation::List(copy)) = &list {
                            if !matches!(copy.copied, Copied::Set) {
                                done.respelled += items_in(&copy.new)?;
                                done.respelled_bytes += copy.new.len() as u64;
                            }
                        }
                        let changed = list.is_some();
                        update.operation = list.unwrap_or(update.operation);
                        changed
                    }
                    Form::Patches(limits) => new.patch(&mut update, prev.map(|prev| moved[&prev]), copy.size(), limits)?,
                    Form::Whole => old.whole(&mut update, offset)?,
                };
                update.prev_update_offset = prev.map(|prev| moved[&prev]);
                if changed || was_list || prev.is_some() {
                    record.payload = encoded(&update, record.encoding)?;
                }
                done.changed += u64::from(changed || was_list);
            }
        }
        let at = copy.append_record(&record)?;
        moved.insert(offset, at);
        old.places.lock().insert(record.id, offset);
        new.places.lock().insert(record.id, at);
    }
    copy.sync()?;
    done.log_after = copy.size();
    let newest = old.places.lock().keys().map(|id| id.0).max().unwrap_or(0);
    Ok((done, moved, newest))
}

/// Have `log` read the blobs of `store`.
fn read_blobs(store: &Path, log: &RecordLog) -> Result<()> {
    let path = store.join("blobs");
    // Made here, it would be made in the store that is only read.
    if path.exists() {
        log.read_blobs_from(Arc::new(BlobStorage::new(path, 1)?));
    }
    Ok(())
}

/// How many blobs the values in the log of `store` name, and the hashes of those
/// that can't be read. Only values name them here: what a message says of its
/// blobs is its caller's. Nothing is written and no lock is taken, so `store`
/// may be a backup, or in use.
pub fn named_blobs(store: &Path) -> Result<(usize, Vec<Hash>)> {
    let log = RecordLog::open_to_read(&store.join("records.log"))?;
    read_blobs(store, &log)?;
    let mut named = HashSet::new();
    for read in log.iter() {
        let Some(StateOperation::Patch(patch)) = update_of(&read?.1).map(|update| update.operation) else { continue };
        named.extend(patch.steps.iter().filter_map(|step| match step {
            PatchStep::Blob { hash, .. } => Some(*hash),
            _ => None,
        }));
    }
    let mut lost: Vec<Hash> = named.iter().filter(|hash| !matches!(log.read_blob(hash), Ok(Some(_)))).copied().collect();
    lost.sort_by_key(Hash::to_hex);
    Ok((named.len(), lost))
}

/// `error`, which stopped a copy at the first blob that can't be read, with all
/// of them.
fn with_lost_blobs(from: &Path, error: StoreError) -> StoreError {
    let StoreError::Corruption(why) = error else { return error };
    match named_blobs(from) {
        Ok((_, lost)) if !lost.is_empty() => StoreError::Corruption(format!(
            "{why}. {} can't be read of the blobs that values in {} name: {}. Put their files back, or store the same \
             bytes again, and the copy goes on",
            lost.len(),
            from.display(),
            lost.iter().map(Hash::to_hex).collect::<Vec<_>>().join(", ")
        )),
        _ => StoreError::Corruption(why),
    }
}

/// Fail unless `to` holds exactly the records of `from`, in order, each byte
/// for byte once both are written whole and the copy's link names `from`'s
/// place for it. A record that is whole in `from` is compared as it is there.
fn compare(from: &Path, to: &Path) -> Result<()> {
    let source = Arc::new(RecordLog::open_to_read(&from.join("records.log"))?);
    let copy = Arc::new(RecordLog::open_to_read(&to.join("records.log"))?);
    read_blobs(from, &source)?;
    read_blobs(to, &copy)?;
    let mut copies = copy.iter();
    let (mut old, mut new) = (Values::new(&source), Values::new(&copy));
    let mut back = Moved::new();
    for read in source.iter() {
        let (offset, mut record) = read?;
        let (at, mut copied) = copies.next().ok_or_else(|| differs(offset))??;
        old.restate(&mut record, offset, Some)?;
        new.restate(&mut copied, at, |prev| back.get(&prev).copied())?;
        let same = record.id == copied.id
            && record.sequence == copied.sequence
            && record.branch == copied.branch
            && record.timestamp == copied.timestamp
            && record.record_type == copied.record_type
            && record.encoding == copied.encoding
            && record.payload == copied.payload
            && record.caused_by == copied.caused_by
            && record.linked_to == copied.linked_to;
        if !same {
            return Err(differs(offset));
        }
        back.insert(at, offset);
        old.places.lock().insert(record.id, offset);
        new.places.lock().insert(record.id, at);
    }
    match copies.next() {
        None => Ok(()),
        Some(_) => Err(StoreError::Corruption("the copy holds more records than the store".into())),
    }
}

/// The newest whole value of each state as `log` holds it, so the next one is
/// made from it without a read.
struct Values<'a> {
    log: &'a Arc<RecordLog>,
    newest: HashMap<String, Value>,
    /// Where `log` holds each record so far. One whose ID an earlier record
    /// had too takes its place, as in a store's index.
    places: Arc<Mutex<HashMap<RecordId, u64>>>,
}

struct Value {
    offset: u64,
    bytes: Vec<u8>,
    patch: Option<Patch>,
}

impl<'a> Values<'a> {
    fn new(log: &'a Arc<RecordLog>) -> Self {
        let places = Arc::<Mutex<HashMap<RecordId, u64>>>::default();
        let found = Arc::clone(&places);
        log.find_with(move |id| Ok(found.lock().get(&id).copied()));
        Values { log, newest: HashMap::new(), places }
    }

    /// Make a `Set` a patch from the value of the update at `prev`, where that
    /// is a whole value or a patch. `offset` is where `log` will hold it.
    fn patch(&mut self, update: &mut StateUpdateRecord, prev: Option<u64>, offset: u64, limits: Limits) -> Result<bool> {
        if !matches!(update.operation, StateOperation::Set(_) | StateOperation::Snapshot(_)) {
            return Ok(false);
        }
        let before = match (&update.operation, prev) {
            (StateOperation::Set(_), Some(prev)) => self.at(&update.state_id, prev)?,
            _ => None,
        };
        let (StateOperation::Set(bytes) | StateOperation::Snapshot(bytes)) = &update.operation else { unreachable!() };
        let patch = before.and_then(|before| Patch::between(&before.bytes, bytes, before.patch.as_ref(), limits));
        let value = Value { offset, bytes: bytes.clone(), patch: patch.clone() };
        self.newest.insert(update.state_id.clone(), value);
        let changed = patch.is_some();
        if let Some(patch) = patch {
            update.operation = StateOperation::Patch(patch);
        }
        Ok(changed)
    }

    /// Write the update that `record` at `offset` holds whole, with the link
    /// that `link` gives for its own. One whose link names no update stays.
    fn restate(&mut self, record: &mut Record, offset: u64, link: impl Fn(u64) -> Option<u64>) -> Result<()> {
        let Some(mut update) = update_of(record) else { return Ok(()) };
        let prev = update.prev_update_offset;
        let moved = prev.and_then(link);
        if moved.is_some() != prev.is_some() {
            return Ok(());
        }
        let was_short = matches!(update.operation, StateOperation::List(_) | StateOperation::Patch(_));
        update.operation = with_text(self.log, record, offset, update.operation)?;
        self.whole(&mut update, offset)?;
        update.prev_update_offset = moved;
        if was_short || moved != prev {
            record.payload = encoded(&update, record.encoding)?;
        }
        Ok(())
    }

    /// Make a patch the `Set` it was made from. `offset` is where `log` holds
    /// it, and `update` still names the update before it there.
    fn whole(&mut self, update: &mut StateUpdateRecord, offset: u64) -> Result<bool> {
        let (StateOperation::Patch(patch), Some(prev)) = (&update.operation, update.prev_update_offset) else {
            return Ok(false);
        };
        let before = self.at(&update.state_id, prev)?.ok_or_else(|| differs(offset))?;
        let bytes = patch::apply(&before.bytes, std::slice::from_ref(patch))?;
        let value = Value { offset, bytes: bytes.clone(), patch: Some(patch.clone()) };
        self.newest.insert(update.state_id.clone(), value);
        update.operation = StateOperation::Set(bytes);
        Ok(true)
    }

    /// The value of the update at `offset`, if that is a whole value or a
    /// patch. A branch can be at another update than the newest.
    fn at(&mut self, state_id: &str, offset: u64) -> Result<Option<Value>> {
        if let Some(value) = self.newest.remove(state_id).filter(|value| value.offset == offset) {
            return Ok(Some(value));
        }
        let patch = match StateUpdateRecord::decode(&self.log.read_at(offset)?)?.operation {
            StateOperation::Set(_) | StateOperation::Snapshot(_) => None,
            StateOperation::Patch(patch) => Some(patch),
            _ => return Ok(None),
        };
        let operations = ChainWalk::new(self.log, offset, None).operations()?;
        Ok(Some(Value { offset, bytes: materialize_operations(operations)?, patch }))
    }
}

fn update_of(record: &Record) -> Option<StateUpdateRecord> {
    (record.record_type == "state_update").then(|| StateUpdateRecord::decode(record).ok()).flatten()
}

fn encoded(update: &StateUpdateRecord, encoding: PayloadEncoding) -> Result<Vec<u8>> {
    match encoding {
        PayloadEncoding::MessagePack => Ok(update.encode()?.0),
        // What releases before MessagePack wrote.
        PayloadEncoding::Json | PayloadEncoding::Raw => {
            serde_json::to_vec(update).map_err(|e| StoreError::Serialization(e.to_string()))
        }
    }
}

/// How many items `items` holds, with commas between them.
fn items_in(items: &[u8]) -> Result<u64> {
    let list = [b"[", items, b"]"].concat();
    let items: Vec<IgnoredAny> =
        serde_json::from_slice(&list).map_err(|e| StoreError::Deserialization(e.to_string()))?;
    Ok(items.len() as u64)
}

fn differs(offset: u64) -> StoreError {
    StoreError::Corruption(format!("the copy of the record at offset {offset} isn't the same record"))
}

fn copy_synced(from: &Path, to: &Path) -> Result<()> {
    fs::copy(from, to)?;
    Ok(File::open(to)?.sync_all()?)
}

fn link_all(from: &Path, to: &Path) -> Result<()> {
    fs::create_dir_all(to)?;
    if !from.exists() {
        return Ok(());
    }
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.path().is_dir() {
            link_all(&entry.path(), &target)?;
            continue;
        }
        if target.exists() {
            if is_same_file(entry.path(), &target)? {
                continue;
            }
            // From a run that stopped. The store may have had a damaged one then.
            fs::remove_file(&target)?;
        }
        if fs::hard_link(entry.path(), &target).is_err() {
            // Half a file, as a kill leaves it, must not pass for the blob.
            let part = target.with_extension("part");
            copy_synced(&entry.path(), &part)?;
            fs::rename(part, target)?;
        }
    }
    Ok(sync_directory_at(to)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{PatchStep, RecordInput, StateRegistration};
    use crate::{Sequence, StoreConfig};

    const LIST: StateStrategy = StateStrategy::AppendLog { delta_snapshot_every: 5, full_snapshot_every: 4 };

    fn open(path: &Path) -> Store {
        Store::open_or_create(StoreConfig { path: path.into(), blob_cache_size: 10, create_if_missing: true }).unwrap()
    }

    fn new_store(path: &Path, states: &[(&str, StateStrategy)]) -> Store {
        let store = open(path);
        for (id, strategy) in states {
            let registration = StateRegistration { id: (*id).into(), strategy: strategy.clone(), initial_value: None };
            store.register_state(registration).unwrap();
        }
        store
    }

    /// The store at `from` with each record as `change` leaves it.
    fn rewrite(from: &Path, to: &Path, whole: bool, mut change: impl FnMut(&mut Record, Option<&mut StateUpdateRecord>)) {
        fs::create_dir_all(to.join("blobs")).unwrap();
        let mut moved = Moved::new();
        let source = RecordLog::open_to_read(&from.join("records.log")).unwrap();
        let log = RecordLog::open(to.join("records.log")).unwrap();
        for read in source.iter() {
            let (offset, mut record) = read.unwrap();
            let mut update = update_of(&record);
            change(&mut record, update.as_mut());
            if let Some(mut update) = update {
                update.prev_update_offset = update.prev_update_offset.map(|prev| moved[&prev]);
                record.payload = encoded(&update, record.encoding).unwrap();
            }
            moved.insert(offset, log.append_record(&record).unwrap());
        }
        let states = StateManager::load(from.join("state.bin")).unwrap();
        states.save_moved(&to.join("state.bin"), &moved, whole).unwrap();
        BranchManager::load(from.join("branches.bin")).unwrap().save_at(to.join("branches.bin")).unwrap();
        for name in ["MANIFEST", "LOCK"] {
            fs::copy(from.join(name), to.join(name)).unwrap();
        }
    }

    /// Each state at every sequence.
    fn every_moment(path: &Path, states: &[(&str, StateStrategy)]) -> Vec<Option<Vec<u8>>> {
        let store = open(path);
        let read = |id| (0..=store.current_branch().head.0).map(move |at| (id, Sequence(at)));
        states.iter().flat_map(|(id, _)| read(*id)).map(|(id, at)| store.get_state_at(id, at).unwrap()).collect()
    }

    fn updates(path: &Path) -> Vec<StateUpdateRecord> {
        let log = RecordLog::open_to_read(&path.join("records.log")).unwrap();
        log.iter().filter_map(|read| update_of(&read.unwrap().1)).collect()
    }

    fn named(path: &Path) -> Vec<PatchStep> {
        let steps = updates(path).into_iter().flat_map(|update| match update.operation {
            StateOperation::Patch(patch) => patch.steps,
            _ => Vec::new(),
        });
        steps.filter(|step| matches!(step, PatchStep::From { .. })).collect()
    }

    /// `text` as steps that name what `entries` holds of it.
    fn naming(text: &[u8], entries: &[(RecordId, usize, Vec<u8>)]) -> Vec<PatchStep> {
        for (record, item, entry) in entries {
            let part = &entry[2..entry.len() - 2];
            if let Some(i) = text.windows(part.len()).position(|window| window == part) {
                let step = PatchStep::From { record: *record, item: *item as u32, at: 2, len: part.len() as u64 };
                let after = naming(&text[i + part.len()..], entries);
                return naming(&text[..i], entries).into_iter().chain([step]).chain(after).collect();
            }
        }
        if text.is_empty() { Vec::new() } else { vec![PatchStep::Insert(text.to_vec())] }
    }

    #[test]
    fn a_body_that_names_what_earlier_records_brought_goes_there_and_back() {
        let dir = tempfile::TempDir::new().unwrap();
        let [plain, names, patches, back, straight] =
            ["plain", "names", "patches", "back", "straight"].map(|name| dir.path().join(name));
        // Not `PatchFromLog`, as `rewrite` below gives a record another ID,
        // which no step of the store's own may name.
        let states = [("body", StateStrategy::Patch), ("list", LIST), ("table", StateStrategy::Snapshot)];
        let text = |n: u64| {
            // Turned, as the last digits of the product are the same for every `n`.
            let word = |k: u64| (n * 64 + k).wrapping_mul(0x9E37_79B9_7F4A_7C15).rotate_left(32);
            let words = (1..=12).map(|k| format!("{:016x}", word(k)));
            format!(r#"{{"n":{n},"text":"{}"}}"#, words.collect::<String>())
        };
        let json = |rows: &[String]| StateOperation::Set(format!("[{}]", rows.join(",")).into_bytes());
        let [first, second] = [text(100), text(200)];
        {
            let store = new_store(&plain, &states);
            let mut table: Vec<String> = (0..300).map(|i| format!(r#"{{"row":{i},"seen":{}}}"#, i * 7919)).collect();
            let mut recent = Vec::new();
            for n in 0..100 {
                store.append(RecordInput::raw("message", text(10 * n).into_bytes())).unwrap();
                let [one, two] = [text(10 * n + 1), text(10 * n + 2)];
                recent.extend([text(10 * n), one.clone()]);
                let list = match n % 5 {
                    3 => {
                        recent.push(two.clone());
                        StateOperation::AppendMany(vec![one.into_bytes(), two.into_bytes()])
                    }
                    4 => StateOperation::Edit { index: n as usize % 4, new_value: one.into_bytes() },
                    _ => StateOperation::Append(one.into_bytes()),
                };
                store.update_state("list", list).unwrap();
                recent.drain(..recent.len().saturating_sub(12));
                // Soon after a whole value, so this one is a patch.
                if n == 62 {
                    recent.extend([first.clone(), second.clone()]);
                }
                store.update_state("body", json(&recent)).unwrap();
                table[n as usize * 7919 % 300] = format!(r#"{{"changed":{n}}}"#);
                store.update_state("table", json(&table)).unwrap();
            }
        }
        // As a release that writes such steps would. One ID is given to two
        // records, which no release does in a log that opens: the store and
        // the converter must take the same one, the later.
        let mut entries: Vec<(RecordId, usize, Vec<u8>)> = Vec::new();
        let mut twice = None;
        rewrite(&plain, &names, false, |record, update| {
            if record.payload == first.as_bytes() {
                twice = Some(record.id);
            }
            if record.payload == second.as_bytes() {
                record.id = twice.unwrap();
                // The index expects the IDs of each type to rise.
                record.record_type = "note".into();
                entries.retain(|(id, ..)| *id != record.id);
            }
            if let Some(StateUpdateRecord { operation: StateOperation::Patch(patch), .. }) = update {
                if record.id.0 > 150 {
                    let steps = std::mem::take(&mut patch.steps).into_iter().flat_map(|step| match step {
                        PatchStep::Insert(text) => naming(&text, &entries),
                        step => vec![step],
                    });
                    patch.steps = steps.collect();
                }
            }
            let brought = patch::brought(record).unwrap_or_default();
            entries.extend(brought.into_iter().enumerate().map(|(item, entry)| (record.id, item, entry)));
        });
        let steps = named(&names);
        let is = |id: Option<RecordId>| steps.iter().any(|step| matches!(step, PatchStep::From { record, .. } if Some(*record) == id));
        assert!(steps.len() > 100, "{}", steps.len());
        assert!(is(twice), "no step names the ID that two records have");
        assert!(steps.iter().any(|step| matches!(step, PatchStep::From { item: 1, .. })));
        let moments = every_moment(&plain, &states);
        assert!(moments == every_moment(&names, &states));

        convert(&names, &patches, Form::Patches(Limits::default())).unwrap();
        assert!(moments == every_moment(&patches, &states));
        assert_eq!(named(&patches), steps);
        let links = [&names, &patches].map(|path| updates(path).into_iter().filter_map(|update| update.prev_update_offset));
        let [long, short] = links;
        assert!(long.zip(short).any(|(long, short)| long > 65_535 && short <= 65_535), "no link got shorter");

        convert(&patches, &back, Form::Whole).unwrap();
        convert(&names, &straight, Form::Whole).unwrap();
        assert!(fs::read(back.join("records.log")).unwrap() == fs::read(straight.join("records.log")).unwrap());
        assert!(updates(&back).iter().all(|update| !matches!(update.operation, StateOperation::Patch(_))));
        assert_eq!(Store::verify_manifest(&back).unwrap() & Store::CONVERTED, 0);
        assert!(moments == every_moment(&back, &states));

        // The copy goes on.
        let next = json(&[text(1), text(991)]);
        let StateOperation::Set(value) = &next else { unreachable!() };
        open(&patches).update_state("body", next.clone()).unwrap();
        assert!(open(&patches).get_state("body").unwrap().as_ref() == Some(value));
    }

    #[test]
    fn a_store_with_an_unknown_feature_is_left_alone() {
        let dir = tempfile::TempDir::new().unwrap();
        let [from, to] = ["from", "to"].map(|name| dir.path().join(name));
        drop(open(&from));
        for bit in (0..64).filter(|bit| Store::CONVERTIBLE & 1 << bit == 0) {
            Store::write_manifest_features(&from, 1 << bit).unwrap();
            assert!(copy_records(&from, &to, Form::Whole).is_err() && convert(&from, &to, Form::Whole).is_err());
            assert!(!to.exists());
        }
    }

    #[test]
    fn a_list_with_fractions_is_copied_as_places() {
        let dir = tempfile::TempDir::new().unwrap();
        let [from, copy] = ["from", "copy"].map(|name| dir.path().join(name));
        let states = [("list", LIST)];
        let entry = |n: usize| format!(r#"{{"n":{n},"text":"{:0200x}","part":0.09090909090909091}}"#, n * 7919);
        {
            let store = new_store(&from, &states);
            for n in 0..60 {
                store.update_state("list", StateOperation::Append(entry(n).into_bytes())).unwrap();
            }
            let list = (10..61).map(entry).collect::<Vec<_>>().join(",");
            store.update_state("list", StateOperation::Set(format!("[{list}]").into_bytes())).unwrap();
        }
        let done = convert(&from, &copy, Form::Patches(Limits::default())).unwrap();
        assert!(done.changed > 10 && done.respelled == 0, "{done:?}");
        let is_whole = |update: &StateUpdateRecord| {
            matches!(
                update.operation,
                StateOperation::Set(_) | StateOperation::Snapshot(_) | StateOperation::DeltaSnapshot(_)
            )
        };
        assert!(updates(&from).iter().filter(|update| is_whole(update)).count() > 10);
        assert!(!updates(&copy).iter().any(is_whole));
        assert!(every_moment(&from, &states) == every_moment(&copy, &states));
    }

    #[test]
    fn records_in_json_go_there_and_back() {
        let dir = tempfile::TempDir::new().unwrap();
        let [new, old, patches, back] = ["new", "old", "patches", "back"].map(|name| dir.path().join(name));
        let value = |n: usize| serde_json::to_vec(&(n..n + 300).collect::<Vec<_>>()).unwrap();
        {
            let store = new_store(&new, &[("table", StateStrategy::Snapshot), ("list", LIST)]);
            for n in 0..60 {
                store.update_state("table", StateOperation::Set(value(n))).unwrap();
                store.update_state("list", StateOperation::Append(n.to_string().into_bytes())).unwrap();
            }
        }
        // The same store as a release before MessagePack wrote it.
        rewrite(&new, &old, true, |record, update| {
            if update.is_some() {
                record.encoding = PayloadEncoding::Json;
            }
        });

        let done = convert(&old, &patches, Form::Patches(Limits::default())).unwrap();
        assert!(done.changed > 30 && done.lists_in_json > 5 && done.lists_in_json_bytes > 0, "{done:?}");
        convert(&patches, &back, Form::Whole).unwrap();
        assert!(fs::read(old.join("records.log")).unwrap() == fs::read(back.join("records.log")).unwrap());
        let [new, patches] = [&new, &patches].map(|path| open(path));
        for id in ["table", "list"] {
            for at in 0..=new.current_branch().head.0 {
                let at = crate::Sequence(at);
                assert!(new.get_state_at(id, at).unwrap() == patches.get_state_at(id, at).unwrap());
            }
        }
    }
}
