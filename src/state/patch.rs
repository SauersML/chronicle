//! A whole value stored as its difference from the value before it.
//!
//! A patch's steps name bytes of the value at the record before it in the
//! chain, which is a whole value or a patch itself. A read goes back to the
//! whole value and puts the patches above it together into one, in pairs, so
//! the value is copied once however many there are.
//!
//! A step can also name bytes that an earlier record brought or a blob holds;
//! `logged_text` and `blob_text` write such steps. They're read once the
//! patches are together, and only those that the value still takes bytes from:
//! what has left it may be lost. The walk along the chain checks the steps'
//! numbers, so the sums here can't overflow. A patch that copies nothing is a
//! whole value, and the walk ends with it.

use super::logged_text::Entries;
use crate::error::{Result, StoreError};
use crate::records::RecordLog;
use crate::types::{Hash, Patch, PatchStep, Record, RecordId, StateOperation, StateUpdateRecord};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use std::collections::HashMap;
use std::fmt;
use std::io::ErrorKind;
use std::ops::Range;

/// When a value is stored whole again.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// Once the patches since the last whole value take this many times the
    /// bytes of the value.
    pub times: u64,
    /// Once there are this many of them.
    pub patches: u32,
}

/// 256 is measured, with requests of 1.5 MB whose patches name their text in
/// the log. With 128 they took a third more, and damage to a message still
/// reached 243 values at the median, not 281. The slowest value took 0.22 s
/// to read from a cold disk, and 0.15 s with 128.
impl Default for Limits {
    fn default() -> Self {
        Limits { times: 2, patches: 256 }
    }
}

/// What the log keeps for a patch besides its steps: the record around it and
/// the names of its fields.
const RECORD: u64 = 300;

/// The shortest range that is looked for in the value before.
const BLOCK: usize = 32;

/// The most blocks that are looked for. A larger value has larger ones.
const MAX_BLOCKS: usize = 1 << 20;

/// Bytes of the value before, or with `INSERTED` set, of the inserted bytes of
/// all patches put together.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Run {
    from: u64,
    len: u64,
}

const INSERTED: u64 = 1 << 63;

/// The steps of some patches that bring bytes, one behind the other. A `Run`
/// with `INSERTED` set takes some of these bytes.
#[derive(Default)]
struct Brought<'a> {
    /// Each with where it starts.
    steps: Vec<(u64, &'a PatchStep)>,
    end: u64,
}

impl<'a> Brought<'a> {
    /// Those of `parts`, and the runs that give in one go what these, oldest
    /// first, make one after the other.
    fn by(parts: impl Iterator<Item = &'a [PatchStep]>) -> Result<(Self, Vec<Run>)> {
        let mut brought = Brought::default();
        let runs = parts.map(|steps| steps.iter().map(|step| brought.run(step)).collect::<Result<Vec<_>>>());
        let runs = together(runs.collect::<Result<_>>()?)?;
        Ok((brought, runs))
    }

    fn run(&mut self, step: &'a PatchStep) -> Result<Run> {
        let len = gives(step);
        if let PatchStep::Copy(from, _) = *step {
            return Ok(Run { from, len });
        }
        let from = self.end;
        self.end = from.checked_add(len).filter(|end| *end < INSERTED).ok_or_else(malformed)?;
        self.steps.push((from, step));
        Ok(Run { from: INSERTED | from, len })
    }

    /// The steps that `run` takes bytes from, and which of theirs.
    fn within(&self, run: Run) -> impl Iterator<Item = (&'a PatchStep, Range<usize>)> + '_ {
        let from = run.from & !INSERTED;
        let to = from + run.len;
        let first = self.steps.partition_point(|(start, _)| *start <= from).saturating_sub(1);
        self.steps[first..]
            .iter()
            .take_while(move |(start, _)| *start < to)
            .map(move |&(start, step)| {
                let end = to.min(start + gives(step));
                (step, (from.max(start) - start) as usize..(end - start) as usize)
            })
            .filter(|(_, within)| !within.is_empty())
    }
}

impl Patch {
    /// The patch from `old` to `new`, after `before` if the record of `old` is
    /// a patch itself. `None` where `new` is better stored whole.
    pub(crate) fn between(old: &[u8], new: &[u8], before: Option<&Patch>, limits: Limits) -> Option<Patch> {
        Patch::made(old, new, before, limits, &Entries::default(), Some)
    }

    /// `between`, with the texts named that `entries` hold, and the blobs that
    /// their log reads. `read` puts them back into the patch.
    pub(super) fn made(
        old: &[u8],
        new: &[u8],
        before: Option<&Patch>,
        limits: Limits,
        entries: &Entries,
        read: impl FnOnce(Patch) -> Option<Patch>,
    ) -> Option<Patch> {
        let (sum, patches) = before.map_or((0, 0), |patch| (patch.patch_sum, patch.patches));
        let most = (limits.times * new.len() as u64).checked_sub(sum)?;
        if patches >= limits.patches {
            return None;
        }
        let steps = steps(old, new, entries, most.min(new.len() as u64).checked_sub(RECORD)?)?;
        let steps = entries.name_blobs(old, new, steps);
        let patch = Patch {
            len: new.len() as u64,
            crc32: crc32fast::hash(new),
            patch_sum: sum + RECORD + steps.iter().map(size).sum::<u64>(),
            patches: patches + 1,
            item_count: super::manager::replaced_item_count(new),
            steps,
        };
        // A fault in the differ costs a larger record and never a value.
        apply(old, &[read(patch.clone())?]).is_ok_and(|value| value == new).then_some(patch)
    }
}

/// The value that `patches`, oldest first, make of `whole`. They name nothing.
pub(crate) fn apply(whole: &[u8], patches: &[Patch]) -> Result<Vec<u8>> {
    put_together(whole, patches, no_names)
}

/// The bytes that steps name, where none may name any.
pub(super) fn no_names(steps: &[PatchStep]) -> Result<Vec<Vec<u8>>> {
    if steps.is_empty() { Ok(Vec::new()) } else { Err(malformed()) }
}

/// `apply`, where `read` gives the bytes that each of some steps names. It's
/// asked once, for those that the value has and for no others.
fn put_together(
    whole: &[u8],
    patches: &[Patch],
    read: impl FnOnce(&[PatchStep]) -> Result<Vec<Vec<u8>>>,
) -> Result<Vec<u8>> {
    let Some(newest) = patches.last() else { return Ok(whole.to_vec()) };
    let (brought, runs) = Brought::by(patches.iter().map(|patch| &patch.steps[..]))?;
    let inserted = runs.iter().filter(|run| run.from & INSERTED != 0).flat_map(|run| brought.within(*run));
    let names: Vec<_> = inserted.filter(|(step, _)| named(step).is_some()).map(|(step, within)| cut(step, within)).collect();
    let mut texts = read(&names)?.into_iter();
    let mut value = Vec::new();
    for run in runs {
        if run.from & INSERTED == 0 {
            let end = run.from.checked_add(run.len).ok_or_else(malformed)?;
            value.extend_from_slice(whole.get(run.from as usize..end as usize).ok_or_else(malformed)?);
            continue;
        }
        for (step, within) in brought.within(run) {
            match step {
                PatchStep::Insert(bytes) => value.extend_from_slice(&bytes[within]),
                _ => value.extend(texts.next().ok_or_else(malformed)?),
            }
        }
    }
    if value.len() as u64 != newest.len || crc32fast::hash(&value) != newest.crc32 {
        return Err(StoreError::Corruption(
            "a value put together from patches doesn't match its checksum: the last whole value or a patch above it is damaged".into(),
        ));
    }
    Ok(value)
}

/// `operations`, oldest first, with a whole value and the patches after it as
/// one `Set` of the value they give. `read` gives the bytes that each of some
/// steps names.
pub(super) fn resolve(
    operations: Vec<StateOperation>,
    read: impl FnOnce(&[PatchStep]) -> Result<Vec<Vec<u8>>>,
) -> Result<Vec<StateOperation>> {
    let Some(last) = operations.iter().rposition(|op| matches!(op, StateOperation::Patch(_))) else {
        return Ok(operations);
    };
    let mut operations = operations.into_iter();
    // The first may be a patch as well, if it copies nothing.
    let (mut whole, mut patches) = (Vec::new(), Vec::new());
    for (n, operation) in operations.by_ref().take(last + 1).enumerate() {
        match operation {
            StateOperation::Set(value) | StateOperation::Snapshot(value) if n == 0 => whole = value,
            StateOperation::Patch(patch) => patches.push(patch),
            _ => return Err(malformed()),
        }
    }
    let value = put_together(&whole, &patches, read)?;
    Ok(std::iter::once(StateOperation::Set(value)).chain(operations).collect())
}

/// Fail unless the lengths of the steps of `patch`, which the record `own`
/// holds, add up to its value's.
pub(super) fn check(patch: &Patch, own: RecordId) -> Result<()> {
    let len = |step: &PatchStep| match step {
        PatchStep::Copy(from, len) => from.checked_add(*len).filter(|end| *end < INSERTED).map(|_| *len),
        step => Some(gives(step)),
    };
    if patch.steps.iter().try_fold(0u64, |sum, step| sum.checked_add(len(step)?)) != Some(patch.len) {
        return Err(StoreError::Corruption(format!("the steps of the patch in record {} can't give its value", own.0)));
    }
    Ok(())
}

/// How many bytes of the value `step` gives.
pub(super) fn gives(step: &PatchStep) -> u64 {
    match step {
        PatchStep::Insert(bytes) => bytes.len() as u64,
        PatchStep::Copy(_, len) | PatchStep::From { len, .. } | PatchStep::Blob { len, .. } => *len,
    }
}

/// The step that gives the bytes `within` of those that `step` gives.
pub(super) fn cut(step: &PatchStep, within: Range<usize>) -> PatchStep {
    let (start, len) = (within.start as u64, within.len() as u64);
    match *step {
        PatchStep::Copy(from, _) => PatchStep::Copy(from + start, len),
        PatchStep::Insert(ref bytes) => PatchStep::Insert(bytes[within].to_vec()),
        PatchStep::From { record, item, at, .. } => PatchStep::From { record, item, at: at.saturating_add(start), len },
        PatchStep::Blob { hash, at, .. } => PatchStep::Blob { hash, at: at.saturating_add(start), len },
    }
}

/// Whether one of `steps` takes bytes from the value before.
pub(super) fn copies(steps: &[PatchStep]) -> bool {
    steps.iter().any(|step| matches!(step, PatchStep::Copy(..)))
}

/// Where the bytes are that a step names.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) enum Source {
    Record(RecordId),
    Blob(Hash),
}

impl fmt::Display for Source {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Source::Record(id) => write!(f, "record {}", id.0),
            Source::Blob(hash) => write!(f, "blob {hash}"),
        }
    }
}

/// What `step` names: which text of which source, and the start and the length
/// of the part that it takes.
pub(super) fn named(step: &PatchStep) -> Option<(Source, u32, u64, u64)> {
    match *step {
        PatchStep::From { record, item, at, len } => Some((Source::Record(record), item, at, len)),
        PatchStep::Blob { hash, at, len } => Some((Source::Blob(hash), 0, at, len)),
        PatchStep::Copy(..) | PatchStep::Insert(_) => None,
    }
}

/// `patch`, which the record `own` holds, with the bytes in it that its steps
/// name in earlier records and in blobs.
pub(crate) fn with_text(log: &RecordLog, own: RecordId, patch: Patch) -> Result<Patch> {
    with_sources(log, own, patch).map(|(patch, _)| patch)
}

/// `with_text`, and how long the texts are that each named source has.
pub(super) fn with_sources(log: &RecordLog, own: RecordId, mut patch: Patch) -> Result<(Patch, HashMap<Source, Vec<u64>>)> {
    check(&patch, own)?;
    let names: Vec<_> = patch.steps.iter().filter(|step| named(step).is_some()).cloned().collect();
    let (texts, lens) = read_named(log, own, &names)?;
    for (step, text) in patch.steps.iter_mut().filter(|step| named(step).is_some()).zip(texts) {
        *step = PatchStep::Insert(text);
    }
    Ok((patch, lens))
}

/// The bytes that each of `steps` names, for the value at the record `own`, and
/// how long the texts are that each named source has.
///
/// Each source is read once, and only one is in memory at a time: a value may
/// take many small pieces of one large message, and of many such messages.
pub(super) fn read_named(
    log: &RecordLog,
    own: RecordId,
    steps: &[PatchStep],
) -> Result<(Vec<Vec<u8>>, HashMap<Source, Vec<u64>>)> {
    let names = steps.iter().map(named).collect::<Option<Vec<_>>>().ok_or_else(malformed)?;
    let mut pieces: HashMap<Source, Vec<usize>> = HashMap::new();
    for (n, (source, ..)) in names.iter().enumerate() {
        pieces.entry(*source).or_default().push(n);
    }
    let mut out = vec![Vec::new(); steps.len()];
    let mut lens = HashMap::new();
    for &(source, ..) in &names {
        let Some(pieces) = pieces.remove(&source) else { continue };
        let lost = |why: &str| StoreError::Corruption(format!("the value at record {} takes bytes from {source}, {why}", own.0));
        let unread = |error: StoreError| {
            let lost = lost(&format!("which can't be read: {error}"));
            match error {
                // The disk failed, which doesn't mean damage.
                StoreError::Io(io) if io.kind() != ErrorKind::UnexpectedEof => {
                    std::io::Error::new(io.kind(), lost.to_string()).into()
                }
                _ => lost,
            }
        };
        let texts = match source {
            Source::Record(id) if id.0 >= own.0 => return Err(lost("which isn't an earlier one")),
            Source::Record(id) => {
                let record = log.read_by_id(id).map_err(unread)?;
                let record = record.ok_or_else(|| lost("which the log doesn't hold"))?;
                brought(&record).ok_or_else(|| lost("which brought none that a patch can name"))?
            }
            Source::Blob(hash) => {
                let content = log.read_blob(&hash).map_err(unread)?;
                vec![STANDARD.encode(content.ok_or_else(|| lost("which isn't stored"))?).into_bytes()]
            }
        };
        for n in pieces {
            let (_, item, at, len) = names[n];
            let text = texts.get(item as usize);
            let bytes = text.and_then(|text| text.get(at as usize..at.checked_add(len)? as usize));
            out[n] = bytes.ok_or_else(|| lost("which brought fewer"))?.to_vec();
        }
        lens.insert(source, texts.iter().map(|text| text.len() as u64).collect());
    }
    Ok((out, lens))
}

/// What `record` brought to the log, by item, as a `From` step counts it.
pub(crate) fn brought(record: &Record) -> Option<Vec<Vec<u8>>> {
    if record.record_type != "state_update" {
        return Some(vec![record.payload.clone()]);
    }
    match StateUpdateRecord::decode(record).ok()?.operation {
        StateOperation::Append(item) | StateOperation::Edit { new_value: item, .. } => Some(vec![item]),
        StateOperation::AppendMany(items) => Some(items),
        _ => None,
    }
}

fn malformed() -> StoreError {
    StoreError::Corruption("a patch doesn't fit the value before it".into())
}

pub(super) fn size(step: &PatchStep) -> u64 {
    match step {
        PatchStep::Copy(..) => 17,
        PatchStep::Insert(bytes) => 12 + bytes.len() as u64,
        PatchStep::From { .. } => 40,
        PatchStep::Blob { .. } => 80,
    }
}

/// The runs that give in one go what `parts`, oldest first, make one after the
/// other.
fn together(mut parts: Vec<Vec<Run>>) -> Result<Vec<Run>> {
    while parts.len() > 1 {
        parts = parts
            .chunks(2)
            .map(|pair| match pair {
                [earlier, later] => compose(earlier, later),
                _ => Ok(pair[0].clone()),
            })
            .collect::<Result<_>>()?;
    }
    Ok(parts.pop().unwrap_or_default())
}

/// The steps that give in one go what `parts`, oldest first, make one after the
/// other. The first copies nothing, so these don't either: each names or
/// inserts what a step of one of the parts did.
pub(super) fn alone(parts: &[Vec<PatchStep>]) -> Result<Vec<PatchStep>> {
    let (brought, runs) = Brought::by(parts.iter().map(|steps| &steps[..]))?;
    let mut out = Steps::default();
    for run in runs {
        if run.from & INSERTED == 0 {
            return Err(malformed());
        }
        brought.within(run).for_each(|(step, within)| out.add(cut(step, within)));
    }
    Ok(out.steps)
}

/// The runs that give in one go what `later` makes of what `earlier` makes.
fn compose(earlier: &[Run], later: &[Run]) -> Result<Vec<Run>> {
    let ends: Vec<u64> = earlier
        .iter()
        .scan(0, |end, run| {
            *end += run.len;
            Some(*end)
        })
        .collect();
    let mut out: Vec<Run> = Vec::with_capacity(earlier.len() + later.len());
    let mut push = |run: Run| match out.last_mut() {
        Some(last) if last.from + last.len == run.from => last.len += run.len,
        _ => out.push(run),
    };
    for &Run { mut from, mut len } in later {
        if from & INSERTED != 0 {
            push(Run { from, len });
            continue;
        }
        let mut i = ends.partition_point(|&end| end <= from);
        while len > 0 {
            let run = earlier.get(i).ok_or_else(malformed)?;
            let into = from - (ends[i] - run.len);
            let taken = len.min(run.len - into);
            push(Run { from: run.from + into, len: taken });
            from += taken;
            len -= taken;
            i += 1;
        }
    }
    Ok(out)
}

/// Steps from `old` to `new` of at most `most` bytes, with the texts named
/// that `entries` hold.
///
/// Those come first, so that a message is named by its own record also where
/// `old` has the same text of an earlier one. Else a value would need that
/// record for as long as such messages go on. The two may already be alike at
/// the edge of what changed, so the look begins as far before it as an entry
/// is long, and ends as far behind it.
fn steps(old: &[u8], new: &[u8], entries: &Entries, most: u64) -> Option<Vec<PatchStep>> {
    let start = same_start(old, new);
    let end = same_end(&old[start..], &new[start..]);
    let longest = entries.longest();
    let (start, end) = (start.saturating_sub(longest), end.saturating_sub(longest));
    let mut out = Steps::default();
    out.copy(0, start);
    let named = entries.name_in(&new[start..new.len() - end]);
    let is_long = |step: &PatchStep| matches!(step, PatchStep::Insert(text) if text.len() >= BLOCK);
    let blocks = named.iter().any(is_long).then(|| Blocks::of(old, start..old.len() - end));
    for step in named {
        match (&step, &blocks) {
            (PatchStep::Insert(text), Some(blocks)) => blocks.steps_to(text, most, &mut out)?,
            _ => out.add(step),
        }
    }
    out.copy(old.len() - end, end);
    (out.size <= most).then_some(out.steps)
}

/// A part of a value, cut into blocks that are found by their hash.
pub(super) struct Blocks<'a> {
    part: &'a [u8],
    /// Where the part starts in the value.
    first: usize,
    block: usize,
    bits: u32,
    /// Which block, plus one, by its hash. A wrong or a lost entry only makes
    /// a patch larger.
    table: Vec<u32>,
}

impl<'a> Blocks<'a> {
    pub(super) fn of(value: &'a [u8], within: Range<usize>) -> Self {
        let first = within.start;
        let part = &value[within];
        let block = (part.len() / MAX_BLOCKS).max(BLOCK);
        let bits = (part.len() / block * 2).next_power_of_two().trailing_zeros();
        let mut blocks = Blocks { part, first, block, bits, table: vec![0; 1 << bits] };
        for (i, bytes) in part.chunks_exact(block).enumerate() {
            let slot = blocks.slot(hash(bytes));
            blocks.table[slot] = i as u32 + 1;
        }
        blocks
    }

    fn slot(&self, hash: u32) -> usize {
        (hash.wrapping_mul(0x9E37_79B1) >> (32 - self.bits)) as usize
    }

    /// Add the steps to `new`, unless `out` gets larger than `most` with them.
    pub(super) fn steps_to(&self, new: &[u8], most: u64, out: &mut Steps) -> Option<()> {
        let (old, block) = (self.part, self.block);
        if old.len() < block || new.len() < block {
            out.insert(new);
            return Some(());
        }
        let leaving = PRIME.wrapping_pow(block as u32);
        let mut rolling = hash(&new[..block]);
        // `new[..done]` is in `out`, and `after` is where the last copy ended.
        let (mut at, mut done, mut after) = (0, 0, 0);
        while at + block <= new.len() {
            let here = &new[at..at + block];
            // As far on in `old` as in `new` since the last copy, then the
            // block with this hash.
            let onward = after + (at - done);
            let found = [Some(onward), self.table[self.slot(rolling)].checked_sub(1).map(|i| i as usize * block)]
                .into_iter()
                .flatten()
                .find(|&from| old.get(from..from + block) == Some(here));
            if let Some(from) = found {
                let back = same_end(&old[..from], &new[done..at]);
                let ahead = same_start(&old[from + block..], &new[at + block..]);
                out.insert(&new[done..at - back]);
                out.copy(self.first + from - back, back + block + ahead);
                at += block + ahead;
                done = at;
                after = from + block + ahead;
                if let Some(next) = new.get(at..at + block) {
                    rolling = hash(next);
                }
            } else {
                if let Some(&entering) = new.get(at + block) {
                    rolling = rolling
                        .wrapping_mul(PRIME)
                        .wrapping_add(u32::from(entering))
                        .wrapping_sub(u32::from(new[at]).wrapping_mul(leaving));
                }
                at += 1;
            }
            if out.size + (at - done) as u64 > most {
                return None;
            }
        }
        out.insert(&new[done..]);
        Some(())
    }
}

#[derive(Default)]
pub(super) struct Steps {
    pub(super) steps: Vec<PatchStep>,
    pub(super) size: u64,
}

impl Steps {
    fn copy(&mut self, from: usize, len: usize) {
        self.add(PatchStep::Copy(from as u64, len as u64));
    }

    fn insert(&mut self, bytes: &[u8]) {
        self.add(PatchStep::Insert(bytes.to_vec()));
    }

    /// Add a step, as part of the last one where it goes on from it.
    pub(super) fn add(&mut self, step: PatchStep) {
        match (self.steps.last_mut(), &step) {
            (_, PatchStep::Copy(_, 0)) => {}
            (_, PatchStep::Insert(bytes)) if bytes.is_empty() => {}
            (Some(PatchStep::Copy(last, n)), PatchStep::Copy(from, len)) if *last + *n == *from => *n += len,
            (Some(PatchStep::Insert(last)), PatchStep::Insert(bytes)) => {
                last.extend_from_slice(bytes);
                self.size += bytes.len() as u64;
            }
            _ => {
                self.size += size(&step);
                self.steps.push(step);
            }
        }
    }
}

const PRIME: u32 = 0x0100_0193;

fn hash(bytes: &[u8]) -> u32 {
    bytes.iter().fold(0u32, |hash, &byte| hash.wrapping_mul(PRIME).wrapping_add(u32::from(byte)))
}

const WIDE: usize = 256;

/// How many bytes `a` and `b` start with alike.
fn same_start(a: &[u8], b: &[u8]) -> usize {
    let wide = a.chunks_exact(WIDE).zip(b.chunks_exact(WIDE)).take_while(|(a, b)| a == b).count() * WIDE;
    wide + a[wide..].iter().zip(&b[wide..]).take_while(|(a, b)| a == b).count()
}

/// How many bytes `a` and `b` end with alike.
fn same_end(a: &[u8], b: &[u8]) -> usize {
    let wide = a.rchunks_exact(WIDE).zip(b.rchunks_exact(WIDE)).take_while(|(a, b)| a == b).count() * WIDE;
    let (a, b) = (&a[..a.len() - wide], &b[..b.len() - wide]);
    wide + a.iter().rev().zip(b.iter().rev()).take_while(|(a, b)| a == b).count()
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn table(rows: usize) -> Vec<Vec<u8>> {
        (0..rows).map(|i| format!("{{\"id\":\"{}\",\"seen\":{},\"open\":false}},", i * 7919, i * i).into_bytes()).collect()
    }

    #[test]
    fn a_step_of_a_later_release_is_named_in_the_error() {
        #[derive(serde::Serialize)]
        enum Later {
            Repeat(u64, u64, u64),
        }
        let step = rmp_serde::to_vec(&Later::Repeat(7, 0, 9)).unwrap();
        let error = rmp_serde::from_slice::<PatchStep>(&step).unwrap_err().to_string();
        assert!(error.contains("Repeat") && error.contains("Copy"), "{error}");
    }

    #[test]
    fn a_step_names_only_bytes_that_an_earlier_record_brought() {
        use crate::types::{BranchId, RecordInput, Sequence, Timestamp};
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("records.log");
        let log = RecordLog::open(&path).unwrap();
        let update = |operation| {
            let update = StateUpdateRecord {
                record_id: RecordId(0),
                global_sequence: Sequence(1),
                state_id: "s".into(),
                prev_update_offset: None,
                operation,
                timestamp: Timestamp::now(),
            };
            let (payload, encoding) = update.encode().unwrap();
            let mut input = RecordInput::raw("state_update", payload);
            input.encoding = encoding;
            input
        };
        for input in [
            RecordInput::raw("message", b"0123456789".to_vec()),
            update(StateOperation::Append(b"abcdef".to_vec())),
            update(StateOperation::AppendMany(vec![b"first".to_vec(), b"second".to_vec()])),
            update(StateOperation::Edit { index: 0, new_value: b"edited".to_vec() }),
            update(StateOperation::Set(b"whole".to_vec())),
        ] {
            log.append(input, BranchId(1), Sequence(1)).unwrap();
        }
        log.sync().unwrap();
        drop(log);
        // A store puts each record it writes in the index, and an open those it lacks.
        let (log, _) = RecordLog::open_indexed(&path, dir.path().join("records.idx")).unwrap();
        let read = |log: &RecordLog, own: u64, steps: &[(u64, u32, u64, u64)]| {
            let len = steps.iter().map(|step| step.3).sum();
            let steps = steps.iter().map(|&(id, item, at, len)| PatchStep::From { record: RecordId(id), item, at, len });
            let patch =
                Patch { steps: steps.collect(), len, crc32: 0, patch_sum: 0, patches: 1, item_count: None };
            with_text(log, RecordId(own), patch).map(|patch| patch.steps)
        };
        let steps = read(&log, 6, &[(1, 0, 2, 3), (2, 0, 0, 6), (3, 1, 3, 3), (3, 0, 0, 5), (4, 0, 1, 5)]).unwrap();
        let expected = ["234", "abcdef", "ond", "first", "dited"];
        assert_eq!(steps, expected.map(|text| PatchStep::Insert(text.into())));

        for (own, step, why) in [
            (9, (5, 0, 0, 1), "none that a patch can name"),
            (9, (9, 0, 0, 1), "isn't an earlier one"),
            (2, (3, 0, 0, 1), "isn't an earlier one"),
            (9, (8, 0, 0, 1), "doesn't hold"),
            (9, (3, 2, 0, 1), "fewer"),
            (9, (1, 0, 8, 3), "fewer"),
            (9, (1, 0, u64::MAX, 2), "fewer"),
        ] {
            let error = read(&log, own, &[step]).unwrap_err().to_string();
            let names = format!("record {own} takes bytes from record {}, ", step.0);
            assert!(error.contains(&names) && error.contains(why), "{error}");
        }

        // One that is damaged, and an index that leads to another.
        let mut bytes = std::fs::read(&path).unwrap();
        let at = bytes.windows(6).position(|part| part == b"abcdef").unwrap();
        bytes[at] ^= 1;
        std::fs::write(&path, bytes).unwrap();
        let wrong = RecordLog::open_to_read(&path).unwrap();
        wrong.find_with(|_| Ok(Some(0)));
        for (log, why) in [(&log, "Checksum"), (&wrong, "has record 1 at offset 0")] {
            let error = read(log, 6, &[(2, 0, 0, 6)]).unwrap_err().to_string();
            assert!(error.contains("record 6 takes bytes from record 2, ") && error.contains(why), "{error}");
        }
    }

    #[test]
    fn a_patch_whose_steps_cannot_give_its_value_is_refused() {
        let dir = tempfile::TempDir::new().unwrap();
        let log = RecordLog::open(dir.path().join("records.log")).unwrap();
        let read = |steps: Vec<PatchStep>, len: u64| {
            with_text(&log, RecordId(7), Patch { steps, len, crc32: 0, patch_sum: 0, patches: 1, item_count: None })
        };
        let copy = PatchStep::Copy;
        assert!(read(vec![copy(5, 3), PatchStep::Insert(b"ab".to_vec())], 5).is_ok());
        for (steps, len) in [
            (vec![copy(5, 3)], 4),
            (vec![copy(INSERTED + 5, 3)], 3),
            (vec![copy(INSERTED - 3, 3)], 3),
            (vec![copy(u64::MAX, 2)], 2),
            // These lengths add up to 2^64 + 1.
            (vec![copy(0, INSERTED - 1), copy(0, INSERTED - 1), copy(0, 3)], 1),
        ] {
            let error = read(steps, len).unwrap_err().to_string();
            assert!(error.contains("record 7 can't give its value"), "{error}");
        }
    }

    fn stored(patch: &Patch) -> u64 {
        patch.steps.iter().map(size).sum()
    }

    #[test]
    fn a_patch_costs_what_changed_and_not_the_value() {
        for rows in [2_000, 20_000] {
            let mut rows = table(rows);
            let old = rows.concat();
            rows[900] = b"{\"changed\":true},".to_vec();
            rows.remove(1_500);
            rows.push(b"{\"id\":\"new\"},".to_vec());
            let patch = Patch::between(&old, &rows.concat(), None, Limits::default()).unwrap();
            assert!(stored(&patch) < 250, "{patch:?}");
            // A row that moves to the front, as the newest of a table does.
            let old = rows.concat();
            let moved = rows.pop().unwrap();
            rows.insert(0, moved);
            let patch = Patch::between(&old, &rows.concat(), None, Limits::default()).unwrap();
            assert!(stored(&patch) < 100, "{patch:?}");
        }
    }

    #[test]
    fn a_value_is_stored_whole_again_after_enough_bytes_or_patches() {
        let mut rows = table(1_000);
        let mut value = rows.concat();
        let mut run = |limits: Limits| {
            let mut before: Option<Patch> = None;
            for n in 0.. {
                rows[n * 7919 % 1_000] = format!("{{\"changed\":{n}}},").into_bytes();
                let next = rows.concat();
                match Patch::between(&value, &next, before.as_ref(), limits) {
                    Some(patch) => before = Some(patch),
                    None => return (n, before.unwrap().patch_sum / next.len() as u64),
                }
                value = next;
            }
            unreachable!()
        };
        assert_eq!(run(Limits { times: 100, patches: 50 }).0, 50);
        let (one, bytes) = run(Limits { times: 1, patches: u32::MAX });
        assert_eq!(bytes, 0, "just under the value's own size");
        assert!(run(Limits { times: 4, patches: u32::MAX }).0 > 2 * one);
    }

    #[test]
    fn a_damaged_value_or_patch_is_an_error() {
        let rows = table(100);
        let (old, new) = (rows.concat(), rows[1..].concat());
        let patch = Patch::between(&old, &new, None, Limits::default()).unwrap();
        assert!(apply(&old, std::slice::from_ref(&patch)).unwrap() == new);
        let mut damaged = old.clone();
        damaged[400] ^= 1;
        assert!(matches!(apply(&damaged, std::slice::from_ref(&patch)), Err(StoreError::Corruption(_))));
        assert!(matches!(apply(&old[..50], &[patch.clone()]), Err(StoreError::Corruption(_))));
        assert!(matches!(apply(&old[..50], &[patch.clone(), patch.clone()]), Err(StoreError::Corruption(_))));
        assert!(resolve(vec![StateOperation::Patch(patch)], no_names).is_err(), "no whole value before it");
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(200))]
        #[test]
        fn many_patches_put_together_give_what_each_after_the_other_gives(
            seed in proptest::collection::vec(0u8..4, 0..2_000),
            edits in proptest::collection::vec(
                (0usize..2_000, 0usize..200, proptest::collection::vec(any::<u8>(), 0..100), 0usize..2_000),
                1..40,
            ),
        ) {
            let mut value = seed.clone();
            let mut patches: Vec<Patch> = Vec::new();
            for (at, removed, inserted, turn) in edits {
                let old = value.clone();
                let at = at.min(value.len());
                let end = (at + removed).min(value.len());
                drop(value.splice(at..end, inserted));
                let turn = turn % (value.len() + 1);
                value.rotate_left(turn);
                let steps = steps(&old, &value, &Entries::default(), u64::MAX).unwrap();
                let patch = Patch {
                    steps, len: value.len() as u64, crc32: crc32fast::hash(&value), patch_sum: 0, patches: 0, item_count: None,
                };
                prop_assert!(apply(&old, std::slice::from_ref(&patch)).unwrap() == value);
                patches.push(patch);
            }
            prop_assert!(apply(&seed, &patches).unwrap() == value);
        }
    }
}
