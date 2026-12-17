//! Record index: finds a record in the log by ID, by branch and sequence, by
//! type, and by the records it names.
//!
//! `records.rows` holds a block of fixed-length rows for each stretch of the
//! log, and `records.idx` a summary of each block. Both only grow at the end.
//! An open reads the summaries, then the log after the last block, and a
//! lookup reads the few rows it needs. So opening a store costs the same
//! however many records it has, but for some hundred bytes a block.
//!
//! Both files are derived from the log. Without them an open reads the whole
//! log and writes them again, and a damaged row is made again from its
//! block's stretch of the log.

use super::log::Counted;
use super::RecordLog;
use crate::error::{Result, StoreError};
use crate::types::{BranchId, Record, RecordId, Sequence};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap};
use std::fs::{File, OpenOptions};
use std::io::{self, BufReader, Seek, SeekFrom, Write};
use std::ops::Range;
use std::path::{Path, PathBuf};

/// Starts each summary in `records.idx`, before its length and its CRC-32.
/// The last byte is the version.
const BLOCK_MAGIC: &[u8; 4] = b"RIX\x03";

/// A block's summary lists the records of a type that has at most this many
/// in it, so listing a rare type reads no rows.
const FEW: usize = 8;

/// A row or a link as `records.rows` holds it, followed by its checksum.
trait Entry: Copy {
    /// With the checksum.
    const LEN: u64;
    fn put(&self, bytes: &mut Vec<u8>);
    fn take(bytes: &[u8]) -> Self;
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Row {
    id: u64,
    offset: u64,
    sequence: u64,
    /// Position in the block's `branches`.
    branch: u32,
    /// Position in the block's `kinds`.
    kind: u32,
}

impl Entry for Row {
    const LEN: u64 = 36;

    fn put(&self, bytes: &mut Vec<u8>) {
        for number in [self.id, self.offset, self.sequence] {
            bytes.extend_from_slice(&number.to_le_bytes());
        }
        bytes.extend_from_slice(&self.branch.to_le_bytes());
        bytes.extend_from_slice(&self.kind.to_le_bytes());
    }

    fn take(bytes: &[u8]) -> Self {
        Self {
            id: u64_at(bytes, 0),
            offset: u64_at(bytes, 8),
            sequence: u64_at(bytes, 16),
            branch: u32_at(bytes, 24),
            kind: u32_at(bytes, 28),
        }
    }
}

/// The record `by` names `named`.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Link {
    named: u64,
    by: u64,
}

impl Entry for Link {
    const LEN: u64 = 20;

    fn put(&self, bytes: &mut Vec<u8>) {
        bytes.extend_from_slice(&self.named.to_le_bytes());
        bytes.extend_from_slice(&self.by.to_le_bytes());
    }

    fn take(bytes: &[u8]) -> Self {
        Self { named: u64_at(bytes, 0), by: u64_at(bytes, 8) }
    }
}

/// Which records a link names: a record's `caused_by`, or its `linked_to`.
#[derive(Clone, Copy)]
enum LinkKind {
    CausedBy = 0,
    LinkedTo = 1,
}

/// The summary of a block: enough to skip the ones a lookup can't match.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
struct Block {
    /// The bytes of the log its rows cover.
    start: u64,
    end: u64,
    /// The last record's, to tell this log from another one.
    timestamp: i64,
    /// Length of the longest record up to `end`.
    longest: u64,
    rows: u32,
    first_id: u64,
    last_id: u64,
    /// Whether the IDs ascend, as every log's should. A block where they
    /// don't is searched row by row.
    ascending: bool,
    branches: Vec<BranchRun>,
    kinds: Vec<Kind>,
    /// Of each `LinkKind`, sorted by the record they name.
    links: [Links; 2],
    /// Where the rows start in `records.rows`.
    #[serde(skip)]
    at: u64,
    /// Where the summary ends in `records.idx`.
    #[serde(skip)]
    summary_end: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct BranchRun {
    branch: BranchId,
    rows: u32,
    min: u64,
    max: u64,
    /// False where the log holds a sequence of the branch out of order or
    /// twice, as a crash under an early release could leave it.
    ascending: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Kind {
    name: String,
    rows: u32,
    /// ID and offset of each, empty for more than `FEW`.
    few: Vec<(u64, u64)>,
}

/// How many links a block has, and the range of the records they name.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
struct Links {
    count: u32,
    min: u64,
    max: u64,
}

impl Block {
    /// Where the links of a kind start in `records.rows`.
    fn links_at(&self, kind: LinkKind) -> u64 {
        let before: u64 = self.links[..kind as usize].iter().map(|links| links.count as u64).sum();
        self.at + self.rows as u64 * Row::LEN + before * Link::LEN
    }

    /// Where its rows and links end in `records.rows`.
    fn rows_end(&self) -> u64 {
        self.links_at(LinkKind::LinkedTo) + self.links[1].count as u64 * Link::LEN
    }

    fn encode(&self) -> Result<Vec<u8>> {
        let summary = rmp_serde::to_vec(self).map_err(|e| StoreError::Serialization(e.to_string()))?;
        let len = u32::try_from(summary.len()).map_err(|e| StoreError::Serialization(e.to_string()))?;
        let mut bytes = BLOCK_MAGIC.to_vec();
        bytes.extend_from_slice(&len.to_le_bytes());
        bytes.extend_from_slice(&crc32fast::hash(&summary).to_le_bytes());
        bytes.extend_from_slice(&summary);
        Ok(bytes)
    }

    /// The summary at the start of `bytes`, if it is whole. Takes it off.
    fn decode(bytes: &mut &[u8]) -> Option<Self> {
        let (header, rest) = bytes.split_at_checked(12)?;
        let (summary, rest) = rest.split_at_checked(u32_at(header, 4) as usize)?;
        if &header[..4] != BLOCK_MAGIC || crc32fast::hash(summary) != u32_at(header, 8) {
            return None;
        }
        let block: Self = rmp_serde::from_slice(summary).ok()?;
        *bytes = rest;
        (block.rows > 0 && block.start < block.end).then_some(block)
    }
}

/// The rows of the log after the last block.
#[derive(Default)]
struct Tail {
    block: Block,
    rows: Vec<Row>,
    /// Of each `LinkKind`, in log order.
    links: [Vec<Link>; 2],
}

impl Tail {
    fn after(last: Option<&Block>) -> Self {
        let mut block = Block::default();
        if let Some(last) = last {
            (block.start, block.end, block.longest, block.at) = (last.end, last.end, last.longest, last.rows_end());
        }
        Self { block, ..Self::default() }
    }

    fn add(&mut self, record: &Record, offset: u64, end: u64) {
        let block = &mut self.block;
        let (id, sequence) = (record.id.0, record.sequence.0);

        let branch = match block.branches.iter().position(|run| run.branch == record.branch) {
            Some(at) => {
                let run = &mut block.branches[at];
                run.rows += 1;
                run.ascending &= sequence > run.max;
                run.min = run.min.min(sequence);
                run.max = run.max.max(sequence);
                at
            }
            None => {
                let run = BranchRun { branch: record.branch, rows: 1, min: sequence, max: sequence, ascending: true };
                block.branches.push(run);
                block.branches.len() - 1
            }
        };
        let kind = block.kinds.iter().position(|kind| kind.name == record.record_type).unwrap_or_else(|| {
            block.kinds.push(Kind { name: record.record_type.clone(), rows: 0, few: Vec::new() });
            block.kinds.len() - 1
        });
        let listed = &mut block.kinds[kind];
        listed.rows += 1;
        if listed.rows as usize <= FEW {
            listed.few.push((id, offset));
        } else {
            listed.few = Vec::new();
        }

        if block.rows == 0 {
            (block.first_id, block.last_id, block.ascending) = (id, id, true);
        } else {
            block.ascending &= id > block.last_id;
            block.first_id = block.first_id.min(id);
            block.last_id = block.last_id.max(id);
        }
        for (kind, named) in [&record.caused_by, &record.linked_to].into_iter().enumerate() {
            for named in named {
                let links = &mut block.links[kind];
                links.min = if links.count == 0 { named.0 } else { links.min.min(named.0) };
                links.max = links.max.max(named.0);
                links.count += 1;
                self.links[kind].push(Link { named: named.0, by: id });
            }
        }
        self.rows.push(Row { id, offset, sequence, branch: branch as u32, kind: kind as u32 });
        block.rows += 1;
        block.end = end;
        block.longest = block.longest.max(end - offset);
        block.timestamp = record.timestamp.0;
    }

    /// The rows and links as `records.rows` holds them.
    fn encode(&self) -> Vec<u8> {
        fn put(bytes: &mut Vec<u8>, block: &Block, entry: &impl Entry) {
            let start = bytes.len();
            entry.put(bytes);
            let checksum = checksum(block, block.at + start as u64, &bytes[start..]);
            bytes.extend_from_slice(&checksum.to_le_bytes());
        }
        let mut bytes = Vec::with_capacity((self.block.rows_end() - self.block.at) as usize);
        self.rows.iter().for_each(|row| put(&mut bytes, &self.block, row));
        for links in &self.links {
            let mut links = links.clone();
            // A stable sort: the links to one record stay in log order.
            links.sort_by_key(|link| link.named);
            links.iter().for_each(|link| put(&mut bytes, &self.block, link));
        }
        bytes
    }
}

/// Of an entry at `at` in `records.rows`. It starts from the entry's place,
/// so rows of another block, or of another index, don't pass for these.
fn checksum(block: &Block, at: u64, entry: &[u8]) -> u32 {
    let place = block.start.rotate_left(20) ^ at;
    let mut hasher = crc32fast::Hasher::new_with_initial(place as u32 ^ (place >> 32) as u32);
    hasher.update(entry);
    hasher.finalize()
}

struct Files {
    log: PathBuf,
    summaries: PathBuf,
    rows: PathBuf,
}

#[derive(Default)]
struct Inner {
    /// `None` for an index kept in memory only.
    files: Option<Files>,
    /// `records.rows`, once it has a block.
    saved: Option<File>,
    blocks: Vec<Block>,
    /// Whether the IDs of the blocks don't ascend from each to the next.
    unordered: bool,
    tail: Tail,
    /// After a failed save, the rows and bytes of log that try again.
    retry: Option<(usize, u64)>,
}

#[cfg(test)]
thread_local! {
    /// How many bytes of `records.rows` this thread has read.
    static BYTES_READ: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

/// Index of every record in the log.
pub struct RecordIndex {
    inner: RwLock<Inner>,
}

impl RecordIndex {
    /// A block is saved once it has this many rows or covers this much log.
    const BLOCK_ROWS: usize = 8 * 1024;
    pub(crate) const BLOCK_LOG_BYTES: u64 = 64 * 1024 * 1024;

    /// A closing store saves its last rows if they cover this much log, so
    /// every open still checks the whole log of a small store.
    pub(crate) const CLOSE_LOG_BYTES: u64 = 1024 * 1024;

    /// An empty index, which isn't saved.
    pub(crate) fn in_memory() -> Self {
        Self { inner: RwLock::default() }
    }

    /// The index saved at `path`, for the log at `log` of `log_len` bytes.
    /// `record_at` reads the log's record at an offset, and says where it
    /// ends.
    ///
    /// Blocks count up to the first one that is damaged or past the log's
    /// end. A log only grows, so if the last row's record is in its place,
    /// the rows before it are right too; if not, no row is used. That holds
    /// for the tools as well: `trim-records-log.py` cuts only the log's end,
    /// and `compact-set-states.py` moves every record after its first change.
    pub(crate) fn load(
        path: PathBuf,
        log: &Path,
        log_len: u64,
        record_at: impl FnOnce(u64) -> Result<(Record, u64)>,
    ) -> Self {
        let rows = path.with_extension("rows");
        let mut inner = Inner { saved: File::open(&rows).ok(), ..Inner::default() };
        let rows_len = inner.saved.as_ref().and_then(|file| file.metadata().ok()).map_or(0, |file| file.len());
        // A file that can't be read costs what a missing one does.
        let summaries = std::fs::read(&path).unwrap_or_default();
        inner.files = Some(Files { log: log.to_path_buf(), summaries: path, rows });

        let mut rest = &summaries[..];
        while let Some(mut block) = Block::decode(&mut rest) {
            let (end, at) = inner.blocks.last().map_or((0, 0), |last| (last.end, last.rows_end()));
            block.at = at;
            block.summary_end = (summaries.len() - rest.len()) as u64;
            if block.start != end || block.end > log_len || block.rows_end() > rows_len {
                break;
            }
            inner.push(block);
        }
        if let Some(last) = inner.blocks.last() {
            let row = inner.rows(inner.blocks.len() - 1, last.rows - 1..last.rows).map(|rows| rows[0]);
            let is_there = row.is_ok_and(|row| {
                record_at(row.offset).is_ok_and(|(record, end)| {
                    record.id.0 == row.id
                        && record.sequence.0 == row.sequence
                        && last.branches.get(row.branch as usize).is_some_and(|run| run.branch == record.branch)
                        && record.timestamp.0 == last.timestamp
                        && end == last.end
                })
            });
            if !is_there {
                tracing::warn!(
                    log = %log.display(),
                    "the saved record index describes another log; reading the whole log"
                );
                inner.blocks = Vec::new();
                inner.unordered = false;
            }
        }
        inner.tail = Tail::after(inner.blocks.last());
        Self { inner: RwLock::new(inner) }
    }

    /// Save the rows that the files lack, once they fill a block or cover
    /// `log_bytes` of the log. The log must be on disk up to the last of
    /// them. Rows that can't be saved stay in memory, and once there are a
    /// block's more, a save tries again.
    pub(crate) fn save(&self, log_bytes: u64) {
        self.save_past(Self::BLOCK_ROWS, log_bytes);
    }

    fn save_past(&self, rows: usize, log_bytes: u64) {
        let mut inner = self.inner.write();
        let (rows, log_bytes) = inner.retry.unwrap_or((rows, log_bytes));
        let has_rows = inner.tail.rows.len();
        let covers = inner.tail.block.end - inner.tail.block.start;
        if inner.files.is_none() || has_rows == 0 || (has_rows < rows && covers < log_bytes) {
            return;
        }
        inner.retry = inner.save_tail().err().map(|error| {
            tracing::warn!(
                %error,
                "cannot save the record index; its newest part stays in memory, and the next open \
                 reads that part of the log again"
            );
            (has_rows + Self::BLOCK_ROWS, covers + Self::BLOCK_LOG_BYTES)
        });
    }

    /// Index the log's next record, which lies at `offset..end`.
    pub(crate) fn add_record(&self, record: &Record, offset: u64, end: u64) {
        self.inner.write().tail.add(record, offset, end);
    }

    /// Where the indexed part of the log ends.
    pub(crate) fn log_end(&self) -> u64 {
        self.inner.read().tail.block.end
    }

    /// Length of the longest record.
    pub(crate) fn longest(&self) -> u64 {
        self.inner.read().tail.block.longest
    }

    /// Highest record ID, 0 for an empty log.
    pub(crate) fn max_id(&self) -> u64 {
        self.inner.read().summaries().map(|block| block.last_id).max().unwrap_or(0)
    }

    /// Highest sequence of each branch.
    pub(crate) fn max_sequences(&self) -> HashMap<BranchId, Sequence> {
        let mut highest = HashMap::<BranchId, Sequence>::new();
        for run in self.inner.read().summaries().flat_map(|block| &block.branches) {
            let max = highest.entry(run.branch).or_default();
            *max = (*max).max(Sequence(run.max));
        }
        highest
    }

    /// How many records a branch has.
    pub(crate) fn count_on(&self, branch: BranchId) -> u64 {
        let inner = self.inner.read();
        let runs = inner.summaries().flat_map(|block| &block.branches);
        runs.filter(|run| run.branch == branch).map(|run| run.rows as u64).sum()
    }

    /// Get the highest sequence for a branch.
    pub fn max_sequence(&self, branch: BranchId) -> Option<Sequence> {
        let inner = self.inner.read();
        let runs = inner.summaries().flat_map(|block| &block.branches);
        runs.filter(|run| run.branch == branch).map(|run| Sequence(run.max)).max()
    }

    /// Get offset for a sequence on a branch.
    pub fn get_offset(&self, branch: BranchId, sequence: Sequence) -> Result<Option<u64>> {
        let found = self.query_range(branch, Some(sequence), Some(sequence), 1, true)?;
        Ok(found.first().map(|(_, offset)| *offset))
    }

    /// Get offset for a record ID.
    pub fn get_offset_by_id(&self, id: RecordId) -> Result<Option<u64>> {
        self.inner.read().offset_of(id.0)
    }

    /// The offsets of several record IDs, in the order given, `None` for an
    /// ID with no record.
    pub fn get_offsets_by_id(&self, ids: &[RecordId]) -> Result<Vec<Option<u64>>> {
        let inner = self.inner.read();
        ids.iter().map(|id| inner.offset_of(id.0)).collect()
    }

    /// Get all record IDs of a given type, in log order, which is ascending
    /// ID order. After a torn tail the log issues the dropped records' IDs
    /// again, so an ID taken before the crash can name a different record
    /// afterwards, possibly of another type.
    pub fn get_by_type(&self, record_type: &str) -> Result<Vec<RecordId>> {
        let found = self.inner.read().of_type(record_type, None)?;
        Ok(found.into_iter().map(|(id, _)| RecordId(id)).collect())
    }

    /// Offsets of a type's records after `offset`, in log order.
    pub(crate) fn offsets_of_type_after(&self, record_type: &str, offset: Option<u64>) -> Result<Vec<u64>> {
        let found = self.inner.read().of_type(record_type, offset)?;
        Ok(found.into_iter().map(|(_, offset)| offset).collect())
    }

    /// Get records that have `id` in their caused_by.
    pub fn get_caused_by(&self, id: RecordId) -> Result<Vec<RecordId>> {
        self.inner.read().naming(id.0, LinkKind::CausedBy)
    }

    /// Get records that have `id` in their linked_to.
    pub fn get_linked_to(&self, id: RecordId) -> Result<Vec<RecordId>> {
        self.inner.read().naming(id.0, LinkKind::LinkedTo)
    }

    /// Offsets of the records on `branch` with sequences in [from, to], in
    /// sequence order, or descending if `reverse`, `limit` at most. Reads
    /// only the blocks that hold them.
    pub fn query_range(
        &self,
        branch: BranchId,
        from: Option<Sequence>,
        to: Option<Sequence>,
        limit: usize,
        reverse: bool,
    ) -> Result<Vec<(Sequence, u64)>> {
        let inner = self.inner.read();
        let (from, to) = (from.map_or(0, |s| s.0), to.map_or(u64::MAX, |s| s.0));
        let mut runs: Vec<(usize, usize, &BranchRun)> = inner
            .summaries()
            .enumerate()
            .filter_map(|(n, block)| {
                let at = block.branches.iter().position(|run| run.branch == branch)?;
                let run = &block.branches[at];
                (run.max >= from && run.min <= to).then_some((n, at, run))
            })
            .collect();
        let in_order = runs.iter().all(|(_, _, run)| run.ascending)
            && runs.windows(2).all(|pair| pair[0].2.max < pair[1].2.min);
        let rows_in = |n: usize, at: usize| -> Result<Vec<(Sequence, u64)>> {
            let rows = inner.rows(n, 0..inner.block(n).rows)?;
            let wanted = rows.iter().filter(|row| row.branch as usize == at && (from..=to).contains(&row.sequence));
            Ok(wanted.map(|row| (Sequence(row.sequence), row.offset)).collect())
        };

        if !in_order {
            // The log holds a sequence twice: the later record answers.
            let mut found = BTreeMap::new();
            for (n, at, _) in &runs {
                found.extend(rows_in(*n, *at)?);
            }
            return Ok(if reverse {
                found.into_iter().rev().take(limit).collect()
            } else {
                found.into_iter().take(limit).collect()
            });
        }
        if reverse {
            runs.reverse();
        }
        let mut found = Vec::new();
        for (n, at, _) in runs {
            if found.len() >= limit {
                break;
            }
            let mut rows = rows_in(n, at)?;
            if reverse {
                rows.reverse();
            }
            rows.truncate(limit - found.len());
            found.append(&mut rows);
        }
        Ok(found)
    }

    /// Get count of records.
    pub fn count(&self) -> usize {
        self.inner.read().summaries().map(|block| block.rows as usize).sum()
    }
}

impl Inner {
    /// Every block's summary, the tail's last.
    fn summaries(&self) -> impl Iterator<Item = &Block> {
        self.blocks.iter().chain(std::iter::once(&self.tail.block))
    }

    /// The `n`th of `summaries`.
    fn block(&self, n: usize) -> &Block {
        self.blocks.get(n).unwrap_or(&self.tail.block)
    }

    fn push(&mut self, block: Block) {
        self.unordered |= !block.ascending || self.blocks.last().is_some_and(|last| last.last_id >= block.first_id);
        self.blocks.push(block);
    }

    fn save_tail(&mut self) -> Result<()> {
        let Some(files) = &self.files else { return Ok(()) };
        let summary = self.tail.block.encode()?;
        let summary_at = self.blocks.last().map_or(0, |last| last.summary_end);
        // The rows first: a summary without them would count.
        write_end(&files.rows, self.tail.block.at, &self.tail.encode())?;
        write_end(&files.summaries, summary_at, &summary)?;
        if self.saved.is_none() {
            self.saved = Some(File::open(&files.rows)?);
        }
        let mut block = std::mem::take(&mut self.tail).block;
        block.summary_end = summary_at + summary.len() as u64;
        self.push(block);
        self.tail = Tail::after(self.blocks.last());
        Ok(())
    }

    /// Rows of the `n`th of `summaries`.
    fn rows(&self, n: usize, range: Range<u32>) -> Result<Cow<'_, [Row]>> {
        let Some(block) = self.blocks.get(n) else {
            return Ok(Cow::Borrowed(&self.tail.rows[range.start as usize..range.end as usize]));
        };
        self.entries(block, block.at, range).map(Cow::Owned)
    }

    /// The entries `range` of a saved block, counted from the one at `at`.
    fn entries<T: Entry>(&self, block: &Block, at: u64, range: Range<u32>) -> Result<Vec<T>> {
        let at = at + range.start as u64 * T::LEN;
        let mut bytes = vec![0; ((range.end - range.start) as u64 * T::LEN) as usize];
        let decode = |bytes: &[u8]| -> Option<Vec<T>> {
            let entries = bytes.chunks_exact(T::LEN as usize).zip((at..).step_by(T::LEN as usize));
            entries
                .map(|(entry, at)| {
                    let (entry, sum) = entry.split_at(T::LEN as usize - 4);
                    (checksum(block, at, entry) == u32_at(sum, 0)).then(|| T::take(entry))
                })
                .collect()
        };
        #[cfg(test)]
        BYTES_READ.with(|read| read.set(read.get() + bytes.len() as u64));
        if self.saved.as_ref().is_some_and(|file| read_at(file, at, &mut bytes).is_ok()) {
            if let Some(entries) = decode(&bytes) {
                return Ok(entries);
            }
        }
        let whole = self.mend(block)?;
        let from = (at - block.at) as usize;
        Ok(decode(&whole[from..from + bytes.len()]).expect("encoded just now"))
    }

    /// Makes a block's rows again from its stretch of the log, and writes
    /// them where they belong.
    fn mend(&self, block: &Block) -> Result<Vec<u8>> {
        let files = self.files.as_ref().expect("a saved block has files");
        tracing::warn!(
            path = %files.rows.display(),
            start = block.start,
            end = block.end,
            "the record index is damaged; making this part of it again from the log"
        );
        let mut log = File::open(&files.log)?;
        log.seek(SeekFrom::Start(block.start))?;
        let mut log = Counted { inner: BufReader::with_capacity(1 << 20, log), read: block.start };
        let mut again = Tail::default();
        (again.block.start, again.block.at, again.block.longest) = (block.start, block.at, block.longest);
        while log.read < block.end {
            let offset = log.read;
            let record = RecordLog::read_record_inner(&mut log, Some(block.end - offset), false, false)?.record;
            again.add(&record, offset, log.read);
        }
        again.block.summary_end = block.summary_end;
        if again.block != *block {
            return Err(StoreError::Corruption(format!(
                "records.log and its index disagree on the records at offsets {} to {}, and the index is \
                 damaged there: close the store and delete records.idx to index the log again",
                block.start, block.end
            )));
        }
        let whole = again.encode();
        let write = || -> io::Result<()> {
            let mut rows = OpenOptions::new().write(true).open(&files.rows)?;
            rows.seek(SeekFrom::Start(block.at))?;
            rows.write_all(&whole)
        };
        if let Err(error) = write() {
            tracing::warn!(%error, path = %files.rows.display(), "cannot mend the record index");
        }
        Ok(whole)
    }

    /// Where the record of an ID is; the later one, where a log holds an ID
    /// twice.
    fn offset_of(&self, id: u64) -> Result<Option<u64>> {
        let saved = if self.unordered {
            0..self.blocks.len()
        } else {
            let n = self.blocks.partition_point(|block| block.last_id < id);
            n..self.blocks.len().min(n + 1)
        };
        for n in std::iter::once(self.blocks.len()).chain(saved.rev()) {
            let block = self.block(n);
            if block.rows == 0 || !(block.first_id..=block.last_id).contains(&id) {
                continue;
            }
            let row = if block.ascending {
                self.search(n, block, id)?
            } else {
                self.rows(n, 0..block.rows)?.iter().rev().find(|row| row.id == id).copied()
            };
            if let Some(row) = row {
                return Ok(Some(row.offset));
            }
        }
        Ok(None)
    }

    /// The row of an ID in a block whose IDs ascend. They bound its place
    /// from both ends: to one row where no ID is missing between them, and
    /// otherwise to as many more as there are IDs missing.
    fn search(&self, n: usize, block: &Block, id: u64) -> Result<Option<Row>> {
        let last = block.rows as u64 - 1;
        let mut low = last.saturating_sub(block.last_id - id) as u32;
        let mut high = last.min(id - block.first_id) as u32 + 1;
        while low < high {
            let middle = low + (high - low) / 2;
            let row = self.rows(n, middle..middle + 1)?[0];
            match row.id.cmp(&id) {
                Ordering::Less => low = middle + 1,
                Ordering::Greater => high = middle,
                Ordering::Equal => return Ok(Some(row)),
            }
        }
        Ok(None)
    }

    /// ID and offset of a type's records after a log offset.
    fn of_type(&self, record_type: &str, after: Option<u64>) -> Result<Vec<(u64, u64)>> {
        let mut found = Vec::new();
        for (n, block) in self.summaries().enumerate() {
            if after.is_some_and(|after| block.end <= after) {
                continue;
            }
            let Some(at) = block.kinds.iter().position(|kind| kind.name == record_type) else {
                continue;
            };
            if block.kinds[at].rows as usize <= FEW {
                found.extend_from_slice(&block.kinds[at].few);
            } else {
                let rows = self.rows(n, 0..block.rows)?;
                found.extend(rows.iter().filter(|row| row.kind as usize == at).map(|row| (row.id, row.offset)));
            }
        }
        if let Some(after) = after {
            found.retain(|(_, offset)| *offset > after);
        }
        Ok(found)
    }

    /// The records that name `id`, in log order.
    fn naming(&self, id: u64, kind: LinkKind) -> Result<Vec<RecordId>> {
        let mut found = Vec::new();
        for block in &self.blocks {
            let links = &block.links[kind as usize];
            if links.count == 0 || !(links.min..=links.max).contains(&id) {
                continue;
            }
            let link = |n: u32| -> Result<Link> { Ok(self.entries::<Link>(block, block.links_at(kind), n..n + 1)?[0]) };
            let (mut low, mut high) = (0, links.count);
            while low < high {
                let middle = low + (high - low) / 2;
                if link(middle)?.named < id {
                    low = middle + 1;
                } else {
                    high = middle;
                }
            }
            for n in low..links.count {
                let link = link(n)?;
                if link.named != id {
                    break;
                }
                found.push(RecordId(link.by));
            }
        }
        let tail = self.tail.links[kind as usize].iter().filter(|link| link.named == id);
        found.extend(tail.map(|link| RecordId(link.by)));
        Ok(found)
    }
}

/// Make `bytes` the end of a file, from `at` on. That cuts off what a save
/// that stopped part way left.
fn write_end(path: &Path, at: u64, bytes: &[u8]) -> Result<()> {
    let mut file = OpenOptions::new().write(true).create(true).truncate(false).open(path)?;
    file.set_len(at)?;
    file.seek(SeekFrom::Start(at))?;
    file.write_all(bytes)?;
    Ok(())
}

#[cfg(unix)]
fn read_at(file: &File, at: u64, bytes: &mut [u8]) -> io::Result<()> {
    std::os::unix::fs::FileExt::read_exact_at(file, bytes, at)
}

#[cfg(windows)]
fn read_at(file: &File, mut at: u64, mut bytes: &mut [u8]) -> io::Result<()> {
    while !bytes.is_empty() {
        let read = std::os::windows::fs::FileExt::seek_read(file, bytes, at)?;
        if read == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        at += read as u64;
        bytes = &mut bytes[read..];
    }
    Ok(())
}

fn u64_at(bytes: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(bytes[at..at + 8].try_into().expect("8 bytes"))
}

fn u32_at(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(bytes[at..at + 4].try_into().expect("4 bytes"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{PayloadEncoding, RecordInput, Timestamp};
    use tempfile::TempDir;

    /// Every record is this long in the logs that aren't on disk.
    const LEN: u64 = 100;

    fn record(id: u64, branch: u64, sequence: u64, record_type: &str, caused_by: &[u64], linked_to: &[u64]) -> Record {
        Record {
            id: RecordId(id),
            sequence: Sequence(sequence),
            branch: BranchId(branch),
            timestamp: Timestamp(id as i64 * 1000),
            record_type: record_type.to_string(),
            payload: Vec::new(),
            encoding: PayloadEncoding::Raw,
            caused_by: caused_by.iter().copied().map(RecordId).collect(),
            linked_to: linked_to.iter().copied().map(RecordId).collect(),
        }
    }

    /// 60 records on three branches, with a gap in the IDs, and branch 3
    /// going back to sequences it already used.
    fn log() -> Vec<Record> {
        let mut next = [0; 4];
        (0..60u64)
            .map(|n| {
                let id = if n < 25 { n + 1 } else { n + 4 };
                let branch = 1 + n % 3;
                if n == 40 {
                    next[3] -= 4;
                }
                next[branch as usize] += 1;
                let kind = ["message", "state_update", "note"][(n * n % 7 % 3) as usize];
                let caused_by: &[u64] = if n % 5 == 4 { &[1, 7] } else { &[] };
                let linked_to: &[u64] = if n % 11 == 3 { &[7] } else { &[] };
                record(id, branch, next[branch as usize], kind, caused_by, linked_to)
            })
            .collect()
    }

    fn offset(n: usize) -> u64 {
        n as u64 * LEN
    }

    /// The index saved at `path`, for a log that isn't on disk.
    fn load(path: &Path, log: &[Record]) -> RecordIndex {
        RecordIndex::load(path.to_path_buf(), Path::new("not on disk"), offset(log.len()), |at| {
            let n = (at / LEN) as usize;
            Ok((log[n].clone(), offset(n + 1)))
        })
    }

    fn add_all(index: &RecordIndex, log: &[Record], from: usize, save_every: usize) {
        for (n, record) in log.iter().enumerate().skip(from) {
            index.add_record(record, offset(n), offset(n + 1));
            index.save_past(save_every, u64::MAX);
        }
    }

    /// Every lookup gives what a walk of the whole log gives.
    fn assert_answers(index: &RecordIndex, log: &[Record]) {
        assert_eq!(index.count(), log.len());
        assert_eq!(index.log_end(), offset(log.len()));
        assert_eq!(index.max_id(), log.iter().map(|record| record.id.0).max().unwrap_or(0));
        for id in (0..70).map(RecordId) {
            let at = log.iter().rposition(|record| record.id == id).map(offset);
            assert_eq!(index.get_offset_by_id(id).unwrap(), at, "{id:?}");
            let naming = |names: fn(&Record) -> &Vec<RecordId>| -> Vec<RecordId> {
                log.iter().filter(|record| names(record).contains(&id)).map(|record| record.id).collect()
            };
            assert_eq!(index.get_caused_by(id).unwrap(), naming(|record| &record.caused_by), "{id:?}");
            assert_eq!(index.get_linked_to(id).unwrap(), naming(|record| &record.linked_to), "{id:?}");
        }
        for kind in ["message", "state_update", "note", "absent"] {
            let of_type = || log.iter().enumerate().filter(move |(_, record)| record.record_type == kind);
            let ids: Vec<_> = of_type().map(|(_, record)| record.id).collect();
            assert_eq!(index.get_by_type(kind).unwrap(), ids, "{kind}");
            for after in [None, Some(0), Some(offset(17)), Some(offset(59))] {
                let offsets: Vec<_> =
                    of_type().map(|(n, _)| offset(n)).filter(|at| after.is_none_or(|after| *at > after)).collect();
                assert_eq!(index.offsets_of_type_after(kind, after).unwrap(), offsets, "{kind} {after:?}");
            }
        }
        for branch in (1..=4).map(BranchId) {
            let model: BTreeMap<Sequence, u64> = log
                .iter()
                .enumerate()
                .filter(|(_, record)| record.branch == branch)
                .map(|(n, record)| (record.sequence, offset(n)))
                .collect();
            assert_eq!(index.max_sequences().get(&branch).copied(), model.keys().max().copied());
            assert_eq!(index.max_sequence(branch), model.keys().max().copied());
            assert_eq!(index.count_on(branch), log.iter().filter(|record| record.branch == branch).count() as u64);
            for (from, to) in [(None, None), (Some(3), Some(9)), (Some(12), None), (None, Some(1)), (Some(90), None)] {
                let (from, to) = (from.map(Sequence), to.map(Sequence));
                for limit in [0, 1, 4, 100] {
                    let within = |(sequence, at): (&Sequence, &u64)| {
                        (from.is_none_or(|from| *sequence >= from) && to.is_none_or(|to| *sequence <= to))
                            .then_some((*sequence, *at))
                    };
                    let forward: Vec<_> = model.iter().filter_map(within).take(limit).collect();
                    let backward: Vec<_> = model.iter().rev().filter_map(within).take(limit).collect();
                    assert_eq!(index.query_range(branch, from, to, limit, false).unwrap(), forward);
                    assert_eq!(index.query_range(branch, from, to, limit, true).unwrap(), backward);
                }
            }
            for sequence in (0..25).map(Sequence) {
                assert_eq!(index.get_offset(branch, sequence).unwrap(), model.get(&sequence).copied());
            }
        }
    }

    #[test]
    fn lookups_answer_as_a_walk_of_the_log_however_it_is_split() {
        let ordered = log();
        // With IDs used twice, though no log that opens holds one twice.
        let mut reused = log();
        for n in 30..60 {
            reused[n].id.0 -= 9;
        }
        assert_answers(&RecordIndex::in_memory(), &[]);
        for log in [ordered, reused] {
            for save_every in [1, 7, 30, 59, 60, 1000] {
                let dir = TempDir::new().unwrap();
                let path = dir.path().join("records.idx");
                let index = load(&path, &[]);
                add_all(&index, &log, 0, save_every);
                assert_answers(&index, &log);
                drop(index);

                // Read again from the files, and grown again after them.
                let index = load(&path, &log);
                let covered = (index.log_end() / LEN) as usize;
                assert_eq!(covered, if save_every > 60 { 0 } else { 60 / save_every * save_every });
                add_all(&index, &log, covered, save_every);
                assert_answers(&index, &log);
            }
        }
    }

    // A failed append leaves an ID without a record.
    #[test]
    fn an_open_reads_one_row_and_a_lookup_by_id_reads_three_at_most() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("records.idx");
        let ids: Vec<u64> = (1..4000).filter(|id| ![7, 1500, 1501].contains(id)).collect();
        let log: Vec<_> = ids
            .iter()
            .map(|id| record(*id, 1, *id, if id % 700 == 0 { "rare" } else { "message" }, &[], &[]))
            .collect();
        add_all(&load(&path, &[]), &log, 0, 1000);
        let read = || BYTES_READ.with(|read| read.replace(0));
        read();
        let index = load(&path, &log[..3000]);
        assert_eq!((index.count(), read()), (3000, Row::LEN));
        for id in 0..3010 {
            let at = ids.binary_search(&id).ok().filter(|n| *n < 3000).map(offset);
            assert_eq!(index.get_offset_by_id(RecordId(id)).unwrap(), at, "{id}");
            assert!(read() <= 3 * Row::LEN, "{id}");
        }
        assert_eq!(index.get_by_type("rare").unwrap(), [700, 1400, 2100, 2800].map(RecordId));
        assert_eq!(read(), 0);
    }

    #[test]
    fn a_damaged_or_cut_file_keeps_the_whole_blocks_before_the_damage() {
        let log = log();
        let dir = TempDir::new().unwrap();
        let (path, rows) = (dir.path().join("records.idx"), dir.path().join("records.rows"));
        let ends: Vec<(u64, u64)> = {
            let index = load(&path, &[]);
            add_all(&index, &log, 0, 20);
            let inner = index.inner.read();
            inner.blocks.iter().map(|block| (block.summary_end, block.rows_end())).collect()
        };
        let whole = (std::fs::read(&path).unwrap(), std::fs::read(&rows).unwrap());
        assert_eq!(*ends.last().unwrap(), (whole.0.len() as u64, whole.1.len() as u64));

        for at in 0..whole.0.len() {
            let good = ends.iter().filter(|(end, _)| *end <= at as u64).count();
            let mut flipped = whole.0.clone();
            flipped[at] ^= 0x10;
            for bytes in [&flipped, &whole.0[..at].to_vec()] {
                std::fs::write(&path, bytes).unwrap();
                assert_eq!(load(&path, &log).count(), good * 20, "byte {at}");
            }
        }
        std::fs::write(&path, &whole.0).unwrap();
        for at in 0..whole.1.len() {
            let good = ends.iter().filter(|(_, end)| *end <= at as u64).count();
            std::fs::write(&rows, &whole.1[..at]).unwrap();
            assert_eq!(load(&path, &log).count(), good * 20, "cut at {at}");
        }

        // The next save writes over what the damage left.
        std::fs::write(&path, &whole.0[..whole.0.len() - 1]).unwrap();
        std::fs::write(&rows, [&whole.1[..], b"left over"].concat()).unwrap();
        let index = load(&path, &log);
        assert_eq!(index.count(), 40);
        add_all(&index, &log, 40, 20);
        assert_answers(&index, &log);
        assert_eq!((std::fs::read(&path).unwrap(), std::fs::read(&rows).unwrap()), whole);
    }

    /// `log()` as a log on disk, which gives its own IDs, and its index in
    /// blocks of `save_every`.
    fn on_disk(dir: &Path, save_every: usize) {
        let records = RecordLog::open(dir.join("records.log")).unwrap();
        let index = reopen(dir);
        for record in log() {
            let mut input = RecordInput::raw(&record.record_type, vec![b'x'; record.id.0 as usize]);
            (input.caused_by, input.linked_to) = (record.caused_by, record.linked_to);
            let (record, offset) = records.append(input, record.branch, record.sequence).unwrap();
            index.add_record(&record, offset, records.size());
            index.save_past(save_every, u64::MAX);
        }
        records.sync().unwrap();
    }

    fn reopen(dir: &Path) -> std::sync::Arc<RecordIndex> {
        RecordLog::open_indexed(&dir.join("records.log"), dir.join("records.idx")).unwrap().1
    }

    /// One result for every lookup, in a fixed order.
    fn lookups(index: &RecordIndex) -> Vec<Result<String>> {
        fn shown<T: std::fmt::Debug>(found: Result<T>) -> Result<String> {
            found.map(|found| format!("{found:?}"))
        }
        let mut found = Vec::new();
        for id in (0..70).map(RecordId) {
            found.push(shown(index.get_offset_by_id(id)));
            found.push(shown(index.get_caused_by(id)));
            found.push(shown(index.get_linked_to(id)));
        }
        for kind in ["message", "state_update", "note"] {
            found.push(shown(index.offsets_of_type_after(kind, None)));
            found.push(shown(index.get_by_type(kind)));
        }
        for branch in (1..=3).map(BranchId) {
            found.push(shown(index.query_range(branch, None, None, 100, false)));
            found.extend((0..25).map(|sequence| shown(index.get_offset(branch, Sequence(sequence)))));
        }
        found
    }

    fn all_right(index: &RecordIndex) -> Vec<String> {
        lookups(index).into_iter().map(|found| found.unwrap()).collect()
    }

    #[test]
    fn a_damaged_row_is_made_again_from_the_log() {
        let dir = TempDir::new().unwrap();
        let rows = dir.path().join("records.rows");
        on_disk(dir.path(), 25);
        let whole = std::fs::read(&rows).unwrap();
        let right = all_right(&reopen(dir.path()));

        // 5 has no factor in common with either length, so this meets every
        // byte of a row and of a link.
        for at in (0..whole.len()).step_by(5) {
            let mut flipped = whole.clone();
            flipped[at] ^= 0x10;
            // Before an open, and under an open store.
            for index in [None, Some(reopen(dir.path()))] {
                std::fs::write(&rows, &flipped).unwrap();
                let index = index.unwrap_or_else(|| reopen(dir.path()));
                assert_eq!(all_right(&index), right, "byte {at}");
                assert_eq!(std::fs::read(&rows).unwrap(), whole, "byte {at}");
            }
        }

        // The rows of an index of the same log with other blocks.
        let other = TempDir::new().unwrap();
        on_disk(other.path(), 20);
        std::fs::copy(other.path().join("records.rows"), &rows).unwrap();
        assert_eq!(all_right(&reopen(dir.path())), right);
    }

    #[test]
    fn a_damaged_row_over_a_damaged_record_is_an_error() {
        let dir = TempDir::new().unwrap();
        let (log, rows) = (dir.path().join("records.log"), dir.path().join("records.rows"));
        on_disk(dir.path(), 25);
        let index = reopen(dir.path());
        let mut bytes = std::fs::read(&rows).unwrap();
        bytes[3 * Row::LEN as usize] ^= 1;
        std::fs::write(&rows, bytes).unwrap();
        // The first record's branch, which no checksum covers.
        let mut bytes = std::fs::read(&log).unwrap();
        bytes[22] ^= 0x10;
        std::fs::write(&log, bytes).unwrap();
        assert!(matches!(index.get_offset_by_id(RecordId(4)), Err(StoreError::Corruption(_))));
        assert!(index.get_offset_by_id(RecordId(5)).unwrap().is_some());
    }

    #[test]
    fn an_index_of_another_log_is_not_used() {
        let log = log();
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("records.idx");
        add_all(&load(&path, &[]), &log, 0, 20);

        // A shorter log, as an older copy of the store has: the blocks it
        // can't hold go.
        assert_eq!(load(&path, &log[..45]).count(), 40);

        // The same shape, written at another time.
        let mut other = log.clone();
        other[59].timestamp = Timestamp(5);
        let index = load(&path, &other);
        assert_eq!((index.count(), index.log_end()), (0, 0));

        // A log whose record there can't be read.
        let index = RecordIndex::load(path, Path::new("not on disk"), offset(60), |_| {
            Err(StoreError::InvalidFormat("no record".into()))
        });
        assert_eq!((index.count(), index.log_end()), (0, 0));
    }

    #[test]
    fn rows_that_cannot_be_saved_stay_in_memory() {
        let log = log();
        for blocked in ["records.idx", "records.rows"] {
            let dir = TempDir::new().unwrap();
            // A directory in the file's place fails every save.
            std::fs::create_dir(dir.path().join(blocked)).unwrap();
            let index = load(&dir.path().join("records.idx"), &[]);
            add_all(&index, &log, 0, 5);
            assert_answers(&index, &log);
        }
    }
}
