//! A list copied by where the log already holds its items
//! (`StateOperation::List`).
//!
//! A copy names its items in blocks of `CHUNK`. A block's table gives each
//! item's place, length and CRC-32. The copy holds the tables of the blocks
//! that changed since the copy before it, and says for every other block where
//! the log holds its table. An item the log doesn't hold as the value spells
//! it is in the copy itself. So a place always leads to an item's own bytes,
//! and never to another place.

use super::cache::{reserialized, Item, StateItems, CHUNK};
use super::{logged_items, patch};
use crate::error::{Result, StoreError};
use crate::records::RecordLog;
use crate::types::{Copied, ListCopy, PatchStep, Record, StateOperation};
use serde::Deserialize;
use serde_bytes::Bytes;
use serde_json::value::RawValue;
use std::collections::HashMap;
use std::sync::Arc;

/// Where the log holds the table of a block.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Table {
    at: u64,
    len: u32,
    crc: u32,
    /// Where the items begin that the table's own record brought.
    base: u64,
}

impl Table {
    /// The `count` items that `table`, the bytes at this place, names.
    fn items(&self, mut table: &[u8], count: usize) -> Option<Vec<Item>> {
        let mut next = [0u64; 2];
        let items = (0..count).map(|_| {
            let head = take(&mut table)?;
            let (own, len) = ((head & 1) as usize, u32::try_from(head >> 1).ok()?);
            let step = take(&mut table)?;
            let offset = next[own].wrapping_add((step >> 1) ^ (step & 1).wrapping_neg());
            next[own] = offset.checked_add(u64::from(len) + 1)?;
            let offset = if own == 1 { self.base.checked_add(offset)? } else { offset };
            Some(Item::Logged { offset, len, crc: take_crc(&mut table)? })
        });
        let items = items.collect::<Option<Vec<_>>>()?;
        table.is_empty().then_some(items)
    }
}

/// Append `n`, seven bits to a byte, the lowest first.
fn put(out: &mut Vec<u8>, mut n: u64) {
    while n >= 0x80 {
        out.push(n as u8 | 0x80);
        n >>= 7;
    }
    out.push(n as u8);
}

fn take(bytes: &mut &[u8]) -> Option<u64> {
    let mut n = 0;
    for shift in (0..u64::BITS).step_by(7) {
        let (&byte, rest) = bytes.split_first()?;
        *bytes = rest;
        n |= u64::from(byte & 0x7f) << shift;
        if byte < 0x80 {
            return Some(n);
        }
    }
    None
}

fn take_crc(bytes: &mut &[u8]) -> Option<u32> {
    let (crc, rest) = bytes.split_first_chunk::<4>()?;
    *bytes = rest;
    Some(u32::from_le_bytes(*crc))
}

/// A `List` operation as its record holds it.
#[derive(Deserialize)]
pub(super) struct List<'a> {
    pub(super) copied: Copied,
    count: usize,
    #[serde(borrow)]
    new: &'a Bytes,
    #[serde(borrow)]
    tables: &'a Bytes,
    #[serde(borrow)]
    blocks: &'a Bytes,
}

impl List<'_> {
    /// Where the log holds each block's table. The list was read from
    /// `payload`, whose first byte the log holds at `payload_at`.
    fn tables(&self, payload: &[u8], payload_at: u64) -> Option<Vec<Table>> {
        let place = |part: &[u8]| payload_at + (part.as_ptr() as usize - payload.as_ptr() as usize) as u64;
        let base = place(self.new);
        let mut own = place(self.tables);
        let mut blocks: &[u8] = self.blocks;
        let mut tables = Vec::new();
        while !blocks.is_empty() {
            let head = take(&mut blocks)?;
            let (len, crc) = (u32::try_from(head >> 1).ok()?, take_crc(&mut blocks)?);
            tables.push(if head & 1 == 1 {
                own += u64::from(len);
                Table { at: own - u64::from(len), len, crc, base }
            } else {
                Table { at: take(&mut blocks)?, len, crc, base: take(&mut blocks)? }
            });
        }
        (tables.len() == self.count.div_ceil(CHUNK)).then_some(tables)
    }

    /// The list's blocks: where the log holds each one's table, and how many
    /// items that names.
    pub(super) fn blocks(&self, payload: &[u8], payload_at: u64) -> Result<Vec<(Table, usize)>> {
        let tables = self.tables(payload, payload_at).ok_or_else(unreadable)?;
        let count = |i| CHUNK.min(self.count - i * CHUNK);
        Ok(tables.into_iter().enumerate().map(|(i, table)| (table, count(i))).collect())
    }
}

fn unreadable() -> StoreError {
    StoreError::Corruption("a list copy names its items in no form this build reads".into())
}

/// The items of each block, given where the log holds its table and how many
/// items that names.
pub(super) fn read_tables(log: &RecordLog, blocks: &[(Table, usize)]) -> Result<Vec<Vec<Item>>> {
    let mut read = Vec::with_capacity(blocks.len());
    // Tables that one copy wrote stand side by side: one read takes them.
    for side_by_side in blocks.chunk_by(|(a, _), (b, _)| a.at + u64::from(a.len) == b.at) {
        let mut bytes = vec![0; side_by_side.iter().map(|(table, _)| table.len as usize).sum()];
        log.read_range(side_by_side[0].0.at, &mut bytes)?;
        let mut rest = &bytes[..];
        for (table, count) in side_by_side {
            let bytes;
            (bytes, rest) = rest.split_at(table.len as usize);
            read.push(if crc32fast::hash(bytes) == table.crc {
                table.items(bytes, *count).ok_or_else(unreadable)?
            } else {
                // Only these items are lost, and the list says so when one is read.
                vec![Item::Lost { at: table.at }; *count]
            });
        }
    }
    Ok(read)
}

/// Where the log holds the table of each block of the list copy in `record`,
/// which is at `offset`. `None` if the record holds none.
pub(crate) fn tables_of(record: &Record, offset: u64) -> Option<Vec<Table>> {
    let list = logged_items::list_in(record)?;
    list.tables(&record.payload, RecordLog::payload_offset(record, offset))
}

/// `operation`, which `record` at `offset` holds, with the text in it that it
/// only names: a `List`'s items, and what a `Patch` takes from other records.
pub(crate) fn with_text(
    log: &Arc<RecordLog>,
    record: &Record,
    offset: u64,
    operation: StateOperation,
) -> Result<StateOperation> {
    match operation {
        StateOperation::List(_) => {}
        StateOperation::Patch(patch) => {
            let patch = patch::with_text(log, record.id, patch)?;
            // One that copies nothing is a whole value.
            return Ok(if patch.steps.iter().any(|step| matches!(step, PatchStep::Copy(..))) {
                StateOperation::Patch(patch)
            } else {
                StateOperation::Set(patch::apply(&[], &[patch])?)
            });
        }
        _ => return Ok(operation),
    }
    let list = logged_items::list_in(record).ok_or(StoreError::NotInitialized)?;
    let mut items = StateItems::in_log(log);
    items.push_blocks(list.blocks(&record.payload, RecordLog::payload_offset(record, offset))?)?;
    let text = items.to_json(0, items.len())?;
    Ok(match list.copied {
        Copied::Set => StateOperation::Set(text),
        Copied::Snapshot => StateOperation::Snapshot(text),
        Copied::DeltaSnapshot => StateOperation::DeltaSnapshot(text),
    })
}

/// Writes a `List` block by block.
#[derive(Default)]
struct Writer {
    count: usize,
    new: Vec<u8>,
    tables: Vec<u8>,
    blocks: Vec<u8>,
}

enum Entry<'a> {
    Logged { offset: u64, len: u32, crc: u32 },
    New(&'a [u8]),
}

impl<'a> Entry<'a> {
    fn of((index, item): (usize, &'a Item)) -> Result<Self> {
        Ok(match item {
            Item::Logged { offset, len, crc } => Entry::Logged { offset: *offset, len: *len, crc: *crc },
            Item::Held(bytes) => Entry::New(bytes),
            Item::Lost { at } => return Err(StoreError::DamagedItem { index, offset: *at }),
        })
    }
}

impl Writer {
    /// A block whose table the log holds.
    fn keep(&mut self, table: &Table, count: usize) {
        put(&mut self.blocks, u64::from(table.len) << 1);
        self.blocks.extend_from_slice(&table.crc.to_le_bytes());
        put(&mut self.blocks, table.at);
        put(&mut self.blocks, table.base);
        self.count += count;
    }

    fn block<'a>(&mut self, items: impl Iterator<Item = Result<Entry<'a>>>) -> Result<()> {
        let start = self.tables.len();
        // Where an item right behind the last one would stand, in the log and
        // in `new`. A comma is between them.
        let mut next = [0u64; 2];
        for item in items {
            let (own, offset, len, crc) = match item? {
                Entry::Logged { offset, len, crc } => (0, offset, len, crc),
                Entry::New(bytes) => {
                    if !self.new.is_empty() {
                        self.new.push(b',');
                    }
                    let offset = self.new.len() as u64;
                    self.new.extend_from_slice(bytes);
                    (1, offset, bytes.len() as u32, crc32fast::hash(bytes))
                }
            };
            let step = offset.wrapping_sub(next[own]) as i64;
            put(&mut self.tables, u64::from(len) << 1 | own as u64);
            put(&mut self.tables, (step << 1 ^ step >> 63) as u64);
            self.tables.extend_from_slice(&crc.to_le_bytes());
            next[own] = offset + u64::from(len) + 1;
            self.count += 1;
        }
        let table = &self.tables[start..];
        put(&mut self.blocks, (table.len() as u64) << 1 | 1);
        self.blocks.extend_from_slice(&crc32fast::hash(table).to_le_bytes());
        Ok(())
    }

    fn len(&self) -> usize {
        self.new.len() + self.tables.len() + self.blocks.len()
    }

    fn finish(self, copied: Copied) -> StateOperation {
        let Writer { count, new, tables, blocks } = self;
        StateOperation::List(ListCopy { copied, count, new, tables, blocks })
    }
}

/// A full copy of the list at `head_offset`. `None` where `logged_items::read`
/// gives none, and for a list written whole and not in serde_json's own
/// spelling, whose text its items don't give.
pub(crate) fn snapshot(log: &Arc<RecordLog>, head_offset: u64) -> Result<Option<StateOperation>> {
    let Some(items) = logged_items::read(log, head_offset, false)?.filter(|items| items.canonical) else {
        return Ok(None);
    };
    let mut copy = Writer::default();
    for table in items.tables() {
        let (start, end) = (copy.count, items.len().min(copy.count + CHUNK));
        match table {
            Some(table) => copy.keep(table, end - start),
            None => copy.block((start..).zip(items.entries(start, end)?).map(Entry::of))?,
        }
    }
    Ok(Some(copy.finish(Copied::Snapshot)))
}

/// The same `Set`, `Snapshot` or `DeltaSnapshot` as a `List`: the items that
/// the list at `prev`, the record before it in its chain, holds become places.
///
/// `None` if that isn't smaller, or if the text isn't that of a list as
/// serde_json spells it.
pub(crate) fn list_copy(
    log: &Arc<RecordLog>,
    prev: Option<u64>,
    operation: &StateOperation,
) -> Result<Option<StateOperation>> {
    let (copied, text) = match operation {
        StateOperation::Set(text) => (Copied::Set, text),
        StateOperation::Snapshot(text) => (Copied::Snapshot, text),
        StateOperation::DeltaSnapshot(text) => (Copied::DeltaSnapshot, text),
        _ => return Ok(None),
    };
    let Some(prev) = prev else { return Ok(None) };
    let Ok(values) = serde_json::from_slice::<Vec<&RawValue>>(text) else {
        return Ok(None);
    };
    let values: Vec<&[u8]> = values.iter().map(|value| value.get().as_bytes()).collect();
    if values.is_empty() || 1 + values.iter().map(|value| value.len() + 1).sum::<usize>() != text.len() {
        return Ok(None);
    }
    let Some(old) = logged_items::read(log, prev, false)? else {
        return Ok(None);
    };
    let own_spelling = |value: &&[u8]| reserialized(value).is_some_and(|own| own == **value);

    let mut copy = Writer::default();
    let mut finder = None;
    let mut read = Vec::new();
    let mut at = 1;
    for (i, block) in values.chunks(CHUNK).enumerate() {
        let start = i * CHUNK;
        let len = block.iter().map(|value| value.len() + 1).sum::<usize>() - 1;
        let block_text = &text[at..at + len];
        at += len + 1;

        // Most often nothing moved: the block is the one that was there.
        if finder.is_none() && start + block.len() <= old.len() {
            read.clear();
            old.read_into(start, start + block.len(), &mut read)?;
            if read == block_text {
                if !old.canonical && !block.iter().all(own_spelling) {
                    return Ok(None);
                }
                let end = start + block.len();
                match old.tables().nth(i).flatten() {
                    Some(table) if end == old.len().min(start + CHUNK) => copy.keep(table, block.len()),
                    _ => copy.block((start..).zip(old.entries(start, end)?).map(Entry::of))?,
                }
                continue;
            }
        }

        let finder = match &mut finder {
            Some(finder) => finder,
            None => finder.insert(Finder::new(&old)?),
        };
        let mut found = block.iter().map(|value| finder.find(value)).collect::<Result<Vec<Option<usize>>>>()?;
        // A checksum can agree by chance, so the bytes decide.
        let mut first = 0;
        while first < found.len() {
            let Some(from) = found[first] else {
                first += 1;
                continue;
            };
            let run = found[first..].iter().zip(from..).take_while(|(found, next)| **found == Some(*next)).count();
            read.clear();
            let spans = old.read_into(from, from + run, &mut read)?;
            for (span, k) in spans.into_iter().zip(first..) {
                if read[span] != *block[k] {
                    found[k] = None;
                }
            }
            first += run;
        }
        let checked = |(value, found): (&&[u8], &Option<usize>)| {
            (found.is_some() && old.canonical) || own_spelling(value)
        };
        if !block.iter().zip(&found).all(checked) {
            return Ok(None);
        }
        copy.block(block.iter().zip(&found).map(|(value, found)| {
            let item = found.map(|i| old.item(i)).transpose()?.flatten();
            item.map_or(Ok(Entry::New(value)), |item| Entry::of((start, item)))
        }))?;
    }
    Ok((copy.len() < text.len()).then(|| copy.finish(copied)))
}

/// Finds a value among a list's items by length and checksum.
struct Finder<'a> {
    old: &'a StateItems,
    first: HashMap<(u32, u32), usize>,
    /// The item behind the last one found, which the next value most often is.
    next: usize,
}

impl<'a> Finder<'a> {
    fn new(old: &'a StateItems) -> Result<Self> {
        let mut first = HashMap::with_capacity(old.len());
        for (i, item) in old.entries(0, old.len())?.enumerate() {
            if let Item::Logged { len, crc, .. } = item {
                first.entry((*len, *crc)).or_insert(i);
            }
        }
        Ok(Finder { old, first, next: 0 })
    }

    fn find(&mut self, value: &[u8]) -> Result<Option<usize>> {
        let key = (value.len() as u32, crc32fast::hash(value));
        let is_next = matches!(self.old.item(self.next)?, Some(Item::Logged { len, crc, .. }) if (*len, *crc) == key);
        let found = if is_next { Some(self.next) } else { self.first.get(&key).copied() };
        if let Some(found) = found {
            self.next = found + 1;
        }
        Ok(found)
    }
}
