//! A copy of a store in the other form: whole values as their differences, or
//! every value whole, as releases before that form read it.
//!
//! Every record is kept, with its ID, sequence, branch and time, so every
//! earlier moment of every state reads as before. Only places in the log
//! change: each update's link to the one before it, and the heads in
//! `state.bin`. The store that is copied is only read.

use crate::error::{Result, StoreError};
use crate::records::RecordLog;
use crate::state::{materialize_operations, patch, ChainWalk, StateManager};
use crate::store::Store;
use crate::types::{Patch, PayloadEncoding, Record, StateOperation, StateStrategy, StateUpdateRecord};
use fs2::FileExt;
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::path::Path;

pub use crate::state::patch::Limits;

/// The form of the copy.
#[derive(Clone, Copy, Debug)]
pub enum Form {
    /// Each `Set` that follows a whole value or a patch as a patch, within
    /// the limits.
    Patches(Limits),
    /// Each patch as the `Set` it was made from.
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
    pub log_before: u64,
    pub log_after: u64,
}

/// Where the copy holds the record at each offset of the store's log.
type Moved = HashMap<u64, u64>;

/// Copy the records that `from`'s log holds now to the directory `to`, for
/// `convert` to go on with. It takes no lock, so a process may go on writing
/// `from`, and `convert` then copies only what it wrote since.
pub fn copy_records(from: &Path, to: &Path, form: Form) -> Result<Converted> {
    refuse_a_store(to)?;
    copy_log(from, to, form).map(|(done, _)| done)
}

/// Make `to` a store with everything that `from` holds, which no process may
/// have open. Files under `blobs/` are linked where they can be. `to` has no
/// MANIFEST until it is complete, so nothing opens it before. A run that
/// stopped goes on where it was.
pub fn convert(from: &Path, to: &Path, form: Form) -> Result<Converted> {
    let lock = OpenOptions::new().read(true).write(true).open(from.join("LOCK"))?;
    lock.try_lock_exclusive().map_err(|_| StoreError::Locked)?;
    let features = Store::verify_manifest(from)?;
    refuse_a_store(to)?;
    let (done, moved) = copy_log(from, to, form)?;
    StateManager::save_moved(&from.join("state.bin"), &to.join("state.bin"), &moved, matches!(form, Form::Whole))?;
    copy_synced(&from.join("branches.bin"), &to.join("branches.bin"))?;
    link_all(&from.join("blobs"), &to.join("blobs"))?;
    let features = match form {
        Form::Patches(_) => features | Store::PATCHES,
        Form::Whole => features & !Store::PATCHES,
    };
    if features == 0 {
        Store::write_manifest(to)?;
    } else {
        Store::write_manifest_features(to, features)?;
    }
    Ok(done)
}

fn refuse_a_store(to: &Path) -> Result<()> {
    fs::create_dir_all(to)?;
    if to.join("MANIFEST").exists() {
        return Err(StoreError::InvalidOperation(format!("{} is a store already", to.display())));
    }
    Ok(())
}

fn copy_log(from: &Path, to: &Path, form: Form) -> Result<(Converted, Moved)> {
    let source = RecordLog::open_to_read(&from.join("records.log"))?;
    let copy = RecordLog::open_with_sync_interval(to.join("records.log"), u64::MAX)?;
    let mut done = Converted { log_before: source.size(), ..Converted::default() };
    let mut moved = Moved::new();
    let (mut next, mut at) = (0, 0);
    while at < copy.size() {
        let (head, end) = source.head_at(next)?;
        let (copied, copy_end) = copy.head_at(at)?;
        if head != copied {
            return Err(differs(next));
        }
        moved.insert(next, at);
        done.found += 1;
        (next, at) = (end, copy_end);
    }
    // Lists and trees have snapshots of their own.
    let states = StateManager::load(from.join("state.bin"))?;
    let is_table = |id: &str| {
        matches!(states.get_strategy(id), Some(StateStrategy::Snapshot | StateStrategy::Patch))
    };
    let mut old = Values::new(&source);
    let mut new = Values::new(&copy);
    for read in source.iter_from(next) {
        let (offset, mut record) = read?;
        done.records += 1;
        if let Some(mut update) = update_of(&record) {
            // A caller can append a record of this type that names any offset.
            let prev = update.prev_update_offset;
            if prev.is_none_or(|prev| moved.contains_key(&prev)) {
                let changed = match form {
                    Form::Patches(_) if !is_table(&update.state_id) => false,
                    Form::Patches(limits) => new.patch(&mut update, prev.map(|prev| moved[&prev]), copy.size(), limits)?,
                    Form::Whole => old.whole(&mut update, offset)?,
                };
                update.prev_update_offset = prev.map(|prev| moved[&prev]);
                if changed || prev.is_some() {
                    record.payload = encoded(&update, record.encoding)?;
                }
                done.changed += u64::from(changed);
            }
        }
        moved.insert(offset, copy.append_record(&record)?);
    }
    copy.sync()?;
    done.log_after = copy.size();
    Ok((done, moved))
}

/// Fail unless `to` holds exactly the records of `from`, in order, each byte
/// for byte once a patch is the `Set` it was made from and its link names
/// `from`'s place for it. Returns how many.
pub fn check_converted(from: &Path, to: &Path) -> Result<u64> {
    let source = RecordLog::open_to_read(&from.join("records.log"))?;
    let copy = RecordLog::open_to_read(&to.join("records.log"))?;
    let mut copies = copy.iter();
    let mut values = Values::new(&copy);
    let mut back = Moved::new();
    let mut records = 0;
    for read in source.iter() {
        let (offset, record) = read?;
        let (at, mut copied) = copies.next().ok_or_else(|| differs(offset))??;
        if let Some(mut update) = update_of(&copied) {
            let prev = update.prev_update_offset;
            if prev.is_none_or(|prev| back.contains_key(&prev)) {
                let changed = values.whole(&mut update, at)?;
                update.prev_update_offset = prev.map(|prev| back[&prev]);
                if changed || prev.is_some() {
                    copied.payload = encoded(&update, copied.encoding)?;
                }
            }
        }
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
        records += 1;
    }
    match copies.next() {
        None => Ok(records),
        Some(_) => Err(StoreError::Corruption("the copy holds more records than the store".into())),
    }
}

/// The newest whole value of each state as `log` holds it, so the next one is
/// made from it without a read.
struct Values<'a> {
    log: &'a RecordLog,
    newest: HashMap<String, Value>,
}

struct Value {
    offset: u64,
    bytes: Vec<u8>,
    patch: Option<Patch>,
}

impl<'a> Values<'a> {
    fn new(log: &'a RecordLog) -> Self {
        Values { log, newest: HashMap::new() }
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

    /// Make a patch the `Set` it was made from. `offset` is where `log` holds
    /// it, and `update` still names the update before it there.
    fn whole(&mut self, update: &mut StateUpdateRecord, offset: u64) -> Result<bool> {
        let (bytes, patch) = match (&update.operation, update.prev_update_offset) {
            (StateOperation::Set(bytes) | StateOperation::Snapshot(bytes), _) => (bytes.clone(), None),
            (StateOperation::Patch(patch), Some(prev)) => {
                let before = self.at(&update.state_id, prev)?.ok_or_else(|| differs(offset))?;
                (patch::apply(&before.bytes, std::slice::from_ref(patch))?, Some(patch.clone()))
            }
            _ => return Ok(false),
        };
        let changed = patch.is_some();
        if changed {
            update.operation = StateOperation::Set(bytes.clone());
        }
        self.newest.insert(update.state_id.clone(), Value { offset, bytes, patch });
        Ok(changed)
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
        let mut operations = ChainWalk::new(self.log, offset, None).collect::<Result<Vec<_>>>()?;
        operations.reverse();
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

fn differs(offset: u64) -> StoreError {
    StoreError::Corruption(format!("the copy of the record at offset {offset} isn't the same record"))
}

fn copy_synced(from: &Path, to: &Path) -> Result<()> {
    fs::copy(from, to)?;
    Ok(File::open(to)?.sync_all()?)
}

fn link_all(from: &Path, to: &Path) -> Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.path().is_dir() {
            link_all(&entry.path(), &target)?;
        } else if !target.exists() && fs::hard_link(entry.path(), &target).is_err() {
            copy_synced(&entry.path(), &target)?;
        }
    }
    Ok(())
}
