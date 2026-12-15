//! Record index: finds a record in the log by ID, by branch and sequence, by
//! type, and by the records it names.
//!
//! `records.idx` holds one 36-byte row per record, in segments that are only
//! ever appended. Rows are read from the file when a lookup needs them, so
//! memory holds a short summary of each segment and the rows of the log's
//! tail: the records since the last segment. An open checks every segment,
//! and each row and link has its own checksum for the reads after that.
//!
//! The file is derived from `records.log`. An open takes the segments whose
//! checksums hold and that describe the log beside them, and scans only the
//! log after them. A missing, torn or foreign file costs a scan of the whole
//! log, which writes it again. Builds that don't know the file ignore it.

use crate::error::{Result, StoreError};
use crate::types::{BranchId, Record, RecordId, Sequence};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap};
use std::fs::{File, OpenOptions};
use std::io::{self, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

/// Starts every segment. The last byte is the format's version.
const SEGMENT_MAGIC: &[u8; 4] = b"RIX\x01";

/// Magic, summary length, body length, checksum of summary and body.
const HEADER_LEN: usize = 16;
/// With the checksum that ends each.
const ROW_LEN: usize = 36;
const LINK_LEN: usize = 21;

/// The tail becomes a segment at this many rows or this much log, whichever
/// comes first. That bounds the rows in memory, the log an open scans, and
/// what a range query reads for a few old records.
const SEGMENT_ROWS: usize = 8 * 1024;
const SEGMENT_LOG_BYTES: u64 = 64 * 1024 * 1024;

/// A closing store leaves less log than this to the next open's scan, so
/// that frequent reopens don't each add a tiny segment.
const CLOSE_LOG_BYTES: u64 = 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq)]
struct Row {
    id: u64,
    offset: u64,
    sequence: u64,
    /// Position in the segment's `branches`.
    branch: u32,
    /// Position in the segment's `types`.
    kind: u32,
}

/// `by` names `named` in its `caused_by`, or in its `linked_to`.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Link {
    linked: bool,
    named: u64,
    by: u64,
}

/// What memory keeps of a segment: enough to skip the ones a lookup can't
/// match.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct Segment {
    /// The bytes of the log the rows cover.
    start: u64,
    end: u64,
    rows: u32,
    links: u32,
    first_id: u64,
    last_id: u64,
    /// Whether IDs ascend, as every log's should. A segment where they don't
    /// is searched row by row.
    ascending: bool,
    /// The last record's place and time, to tell this log from another one.
    last_offset: u64,
    last_timestamp: i64,
    branches: Vec<BranchRun>,
    types: Vec<String>,
    /// Where the rows start in `records.idx`.
    #[serde(skip)]
    at: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct BranchRun {
    branch: BranchId,
    min: u64,
    max: u64,
    /// False where the log holds a sequence of the branch out of order or
    /// twice, as a crash under an early release could leave it.
    ascending: bool,
}

#[derive(Default)]
struct Inner {
    /// `None` until the first segment is written.
    file: Option<File>,
    /// The end of the last whole segment in the file.
    file_len: u64,
    segments: Vec<Segment>,
    /// The rows after the last segment, and their summary.
    tail: Segment,
    tail_rows: Vec<Row>,
    tail_links: Vec<Link>,
    /// Every ID of each type that was asked for, kept current from then on:
    /// a caller that lists a type tends to list it again after each append.
    listed: HashMap<String, Vec<RecordId>>,
    /// After a failed save, the tail size that tries again.
    retry: Option<(usize, u64)>,
}

#[cfg(test)]
thread_local! {
    /// How many bytes of `records.idx` this thread's lookups have read.
    static BYTES_READ: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Index of every record in the log.
pub struct RecordIndex {
    /// `None` for an index kept in memory only.
    path: Option<PathBuf>,
    inner: Mutex<Inner>,
}

impl RecordIndex {
    /// An empty index that is never written.
    pub(crate) fn in_memory() -> Self {
        Self { path: None, inner: Mutex::default() }
    }

    /// Whether this index is written to a file.
    pub(crate) fn is_saved(&self) -> bool {
        self.path.is_some()
    }

    /// The index at `path`, with every leading segment whose checksum holds.
    /// The caller still has to check it against the log (`keep_matching`).
    pub(crate) fn load(path: impl AsRef<Path>) -> Self {
        let path = path.as_ref().to_path_buf();
        let mut inner = Inner::default();
        // Any failure here only costs a longer scan of the log.
        match OpenOptions::new().read(true).write(true).open(&path) {
            Ok(file) => {
                (inner.segments, inner.file_len) = read_segments(&file);
                inner.file = Some(file);
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => tracing::warn!(
                %error,
                path = %path.display(),
                "cannot read the record index; indexing the whole log again"
            ),
        }
        inner.start_tail();
        Self { path: Some(path), inner: Mutex::new(inner) }
    }

    /// Drop the segments that don't describe this log. `record_at` reads the
    /// record at an offset and says where it ends.
    ///
    /// A log only grows, and anything that rewrites one moves the records
    /// after its first change. So where the last row's record is in its
    /// place, with its ID, branch, sequence and time, the rows before it are
    /// right too.
    pub(crate) fn keep_matching(
        &self,
        log_len: u64,
        record_at: impl FnOnce(u64) -> Result<(Record, u64)>,
    ) {
        let mut inner = self.inner.lock();
        let inner = &mut *inner;
        while inner.segments.last().is_some_and(|segment| segment.end > log_len) {
            inner.pop_segment();
        }
        let Some(last) = inner.segments.last() else {
            inner.start_tail();
            return;
        };
        let matches = match (inner.last_row(), record_at(last.last_offset)) {
            (Ok(row), Ok((record, end))) => {
                record.id.0 == row.id
                    && record.sequence.0 == row.sequence
                    && last.branches.get(row.branch as usize).is_some_and(|run| run.branch == record.branch)
                    && record.timestamp.0 == last.last_timestamp
                    && end == last.end
            }
            _ => false,
        };
        if !matches {
            tracing::warn!("records.idx doesn't describe this records.log; indexing the whole log again");
            inner.segments.clear();
            inner.file_len = 0;
        }
        inner.start_tail();
    }

    /// Add the log's next record, which lies at `offset..end`.
    pub fn add(&self, record: &Record, offset: u64, end: u64) {
        let mut inner = self.inner.lock();
        let inner = &mut *inner;
        let tail = &mut inner.tail;
        let (id, sequence) = (record.id.0, record.sequence.0);

        let branch = match tail.branches.iter().position(|run| run.branch == record.branch) {
            Some(at) => {
                let run = &mut tail.branches[at];
                run.ascending &= sequence > run.max;
                run.min = run.min.min(sequence);
                run.max = run.max.max(sequence);
                at
            }
            None => {
                tail.branches.push(BranchRun {
                    branch: record.branch,
                    min: sequence,
                    max: sequence,
                    ascending: true,
                });
                tail.branches.len() - 1
            }
        };
        let kind = match tail.types.iter().position(|kind| *kind == record.record_type) {
            Some(at) => at,
            None => {
                tail.types.push(record.record_type.clone());
                tail.types.len() - 1
            }
        };

        if tail.rows == 0 {
            (tail.first_id, tail.last_id, tail.ascending) = (id, id, true);
        } else {
            tail.ascending &= id > tail.last_id;
            tail.first_id = tail.first_id.min(id);
            tail.last_id = tail.last_id.max(id);
        }
        let named = record.caused_by.iter().map(|named| (false, named));
        for (linked, named) in named.chain(record.linked_to.iter().map(|named| (true, named))) {
            inner.tail_links.push(Link { linked, named: named.0, by: id });
        }
        inner.tail_rows.push(Row { id, offset, sequence, branch: branch as u32, kind: kind as u32 });
        tail.rows += 1;
        tail.links = inner.tail_links.len() as u32;
        tail.end = end;
        tail.last_offset = offset;
        tail.last_timestamp = record.timestamp.0;

        if let Some(ids) = inner.listed.get_mut(&record.record_type) {
            ids.push(record.id);
        }
    }

    /// Write the tail as a segment if it has grown enough. `synced` is how
    /// much of the log is known to be on disk: a segment never describes
    /// more, so a power loss can't leave rows for records that are gone.
    pub(crate) fn save_if_due(&self, synced: u64) {
        self.save_past(synced, SEGMENT_ROWS, SEGMENT_LOG_BYTES);
    }

    /// `save_if_due` for a store that is closing.
    pub(crate) fn save_at_close(&self, synced: u64) {
        self.save_past(synced, SEGMENT_ROWS, CLOSE_LOG_BYTES);
    }

    fn save_past(&self, synced: u64, rows: usize, log_bytes: u64) {
        let Some(path) = &self.path else { return };
        let mut inner = self.inner.lock();
        let (rows, log_bytes) = inner.retry.unwrap_or((rows, log_bytes));
        let tail_bytes = inner.tail.end - inner.tail.start;
        if inner.tail.end > synced
            || inner.tail_rows.is_empty()
            || (inner.tail_rows.len() < rows && tail_bytes < log_bytes)
        {
            return;
        }
        // The rows stay in memory if they can't be saved, and a later record
        // tries again.
        inner.retry = match inner.write_tail(path) {
            Ok(()) => None,
            Err(error) => {
                tracing::warn!(
                    %error,
                    path = %path.display(),
                    "cannot save the record index; its newest part stays in memory, and the \
                     next open reads that part of the log again"
                );
                Some((inner.tail_rows.len() + SEGMENT_ROWS, tail_bytes + SEGMENT_LOG_BYTES))
            }
        };
    }

    /// Where the indexed part of the log ends.
    pub(crate) fn end(&self) -> u64 {
        self.inner.lock().tail.end
    }

    /// Highest record ID in the log, 0 for an empty one.
    pub(crate) fn max_id(&self) -> u64 {
        self.inner.lock().summaries().map(|segment| segment.last_id).max().unwrap_or(0)
    }

    /// Highest sequence the log holds for each branch.
    pub(crate) fn max_sequences(&self) -> HashMap<BranchId, Sequence> {
        let mut highest = HashMap::new();
        for run in self.inner.lock().summaries().flat_map(|segment| &segment.branches) {
            let max: &mut Sequence = highest.entry(run.branch).or_default();
            *max = (*max).max(Sequence(run.max));
        }
        highest
    }

    /// Get offset for a sequence on a branch.
    pub fn get_offset(&self, branch: BranchId, sequence: Sequence) -> Result<Option<u64>> {
        let found = self.query_range(branch, Some(sequence), Some(sequence), 1, true)?;
        Ok(found.first().map(|(_, offset)| *offset))
    }

    /// Get offset for a record ID.
    pub fn get_offset_by_id(&self, id: RecordId) -> Result<Option<u64>> {
        self.inner.lock().offset_of(id.0)
    }

    /// The offsets of several record IDs, in the order given, `None` for an
    /// ID with no record.
    pub fn get_offsets_by_id(&self, ids: &[RecordId]) -> Result<Vec<Option<u64>>> {
        let inner = self.inner.lock();
        ids.iter().map(|id| inner.offset_of(id.0)).collect()
    }

    /// Whether the index has this record at `offset`, on the branch, at the
    /// sequence and of the type it now shows. A record's checksum covers its
    /// payload only, so this is what finds damage to those fields.
    pub(crate) fn describes(&self, record: &Record, offset: u64) -> Result<bool> {
        let inner = self.inner.lock();
        let Some((n, row)) = inner.find(record.id.0, Some(offset))? else {
            return Ok(false);
        };
        let segment = inner.segments.get(n).unwrap_or(&inner.tail);
        Ok(row.sequence == record.sequence.0
            && segment.branches.get(row.branch as usize).is_some_and(|run| run.branch == record.branch)
            && segment.types.get(row.kind as usize).is_some_and(|kind| *kind == record.record_type))
    }

    /// Get all record IDs of a given type, in log order, which is ascending
    /// ID order. After a torn tail the log issues the dropped records' IDs
    /// again, so an ID taken before the crash can name a different record
    /// afterwards, possibly of another type.
    pub fn get_by_type(&self, record_type: &str) -> Result<Vec<RecordId>> {
        let mut inner = self.inner.lock();
        if let Some(ids) = inner.listed.get(record_type) {
            return Ok(ids.clone());
        }
        let ids: Vec<_> = inner.rows_of_type(record_type, 0)?.iter().map(|row| RecordId(row.id)).collect();
        if !ids.is_empty() {
            inner.listed.insert(record_type.to_string(), ids.clone());
        }
        Ok(ids)
    }

    /// Offsets of the records of a type that lie after `offset`, or of all of
    /// them for `None`.
    pub(crate) fn offsets_of_type_after(&self, record_type: &str, offset: Option<u64>) -> Result<Vec<u64>> {
        let from = offset.map_or(0, |offset| offset + 1);
        let rows = self.inner.lock().rows_of_type(record_type, from)?;
        Ok(rows.iter().map(|row| row.offset).collect())
    }

    /// Get records that have `id` in their caused_by.
    pub fn get_caused_by(&self, id: RecordId) -> Result<Vec<RecordId>> {
        self.inner.lock().naming(id.0, false)
    }

    /// Get records that have `id` in their linked_to.
    pub fn get_linked_to(&self, id: RecordId) -> Result<Vec<RecordId>> {
        self.inner.lock().naming(id.0, true)
    }

    /// Offsets of the records on `branch` with sequences in [from, to], in
    /// sequence order, or descending if `reverse`, `limit` at most. Reads
    /// only the segments that hold them.
    pub fn query_range(
        &self,
        branch: BranchId,
        from: Option<Sequence>,
        to: Option<Sequence>,
        limit: usize,
        reverse: bool,
    ) -> Result<Vec<(Sequence, u64)>> {
        let inner = self.inner.lock();
        let (from, to) = (from.map_or(0, |s| s.0), to.map_or(u64::MAX, |s| s.0));
        let mut runs: Vec<(usize, usize, &BranchRun)> = inner
            .summaries()
            .enumerate()
            .filter_map(|(n, segment)| {
                let at = segment.branches.iter().position(|run| run.branch == branch)?;
                let run = &segment.branches[at];
                (run.max >= from && run.min <= to).then_some((n, at, run))
            })
            .collect();
        let in_order = runs.iter().all(|(_, _, run)| run.ascending)
            && runs.windows(2).all(|pair| pair[0].2.max < pair[1].2.min);
        let rows_in = |n: usize, at: usize| -> Result<Vec<(Sequence, u64)>> {
            Ok(inner
                .rows(n)?
                .iter()
                .filter(|row| row.branch as usize == at && (from..=to).contains(&row.sequence))
                .map(|row| (Sequence(row.sequence), row.offset))
                .collect())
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
        self.inner.lock().summaries().map(|segment| segment.rows as usize).sum()
    }
}

impl Inner {
    /// Every segment's summary, the tail's last.
    fn summaries(&self) -> impl Iterator<Item = &Segment> {
        self.segments.iter().chain(std::iter::once(&self.tail))
    }

    fn start_tail(&mut self) {
        let end = self.segments.last().map_or(0, |segment| segment.end);
        self.tail = Segment { start: end, end, ..Segment::default() };
        self.tail_rows = Vec::new();
        self.tail_links = Vec::new();
    }

    fn pop_segment(&mut self) {
        if let Some(segment) = self.segments.pop() {
            self.file_len = self.segments.last().map_or(0, Segment::file_end);
            tracing::warn!(
                indexed_to = segment.end,
                "records.idx describes more of the log than there is; dropping that part of it"
            );
        }
    }

    fn write_tail(&mut self, path: &Path) -> Result<()> {
        let summary = rmp_serde::to_vec(&self.tail).map_err(|e| StoreError::Serialization(e.to_string()))?;
        let body_len = self.tail_rows.len() * ROW_LEN + self.tail_links.len() * LINK_LEN;
        let mut bytes = Vec::with_capacity(HEADER_LEN + summary.len() + body_len);
        bytes.extend_from_slice(SEGMENT_MAGIC);
        bytes.extend_from_slice(&(summary.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&(body_len as u32).to_le_bytes());
        bytes.extend_from_slice(&[0; 4]);
        bytes.extend_from_slice(&summary);
        for row in &self.tail_rows {
            let start = bytes.len();
            bytes.extend_from_slice(&row.id.to_le_bytes());
            bytes.extend_from_slice(&row.offset.to_le_bytes());
            bytes.extend_from_slice(&row.sequence.to_le_bytes());
            bytes.extend_from_slice(&row.branch.to_le_bytes());
            bytes.extend_from_slice(&row.kind.to_le_bytes());
            seal(&mut bytes, start);
        }
        for link in &self.tail_links {
            let start = bytes.len();
            bytes.push(link.linked as u8);
            bytes.extend_from_slice(&link.named.to_le_bytes());
            bytes.extend_from_slice(&link.by.to_le_bytes());
            seal(&mut bytes, start);
        }
        let checksum = crc32fast::hash(&bytes[HEADER_LEN..]);
        bytes[12..HEADER_LEN].copy_from_slice(&checksum.to_le_bytes());

        if self.file.is_none() {
            let file = OpenOptions::new().read(true).write(true).create(true).truncate(false).open(path)?;
            self.file = Some(file);
        }
        let mut file = self.file.as_ref().expect("opened above");
        // Cuts off what a save that stopped part way left.
        file.set_len(self.file_len)?;
        file.seek(SeekFrom::Start(self.file_len))?;
        file.write_all(&bytes)?;

        let mut segment = std::mem::take(&mut self.tail);
        segment.at = self.file_len + (HEADER_LEN + summary.len()) as u64;
        self.file_len += bytes.len() as u64;
        self.segments.push(segment);
        self.start_tail();
        Ok(())
    }

    /// The rows of the `n`th of `summaries`.
    fn rows(&self, n: usize) -> Result<Cow<'_, [Row]>> {
        let Some(segment) = self.segments.get(n) else {
            return Ok(Cow::Borrowed(&self.tail_rows));
        };
        let bytes = self.read(segment.at, segment.rows as usize * ROW_LEN)?;
        Ok(Cow::Owned(bytes.chunks_exact(ROW_LEN).map(Row::decode).collect::<Result<Vec<_>>>()?))
    }

    fn links(&self, n: usize) -> Result<Cow<'_, [Link]>> {
        let Some(segment) = self.segments.get(n) else {
            return Ok(Cow::Borrowed(&self.tail_links));
        };
        let at = segment.at + segment.rows as u64 * ROW_LEN as u64;
        let bytes = self.read(at, segment.links as usize * LINK_LEN)?;
        Ok(Cow::Owned(bytes.chunks_exact(LINK_LEN).map(Link::decode).collect::<Result<Vec<_>>>()?))
    }

    fn last_row(&self) -> Result<Row> {
        let segment = self.segments.last().ok_or_else(|| StoreError::NotInitialized)?;
        self.row(self.segments.len() - 1, segment.rows as u64 - 1)
    }

    /// One row of the `n`th of `summaries`.
    fn row(&self, n: usize, at: u64) -> Result<Row> {
        match self.segments.get(n) {
            Some(segment) => Row::decode(&self.read(segment.at + at * ROW_LEN as u64, ROW_LEN)?),
            None => Ok(self.tail_rows[at as usize]),
        }
    }

    fn read(&self, at: u64, len: usize) -> Result<Vec<u8>> {
        #[cfg(test)]
        BYTES_READ.with(|read| read.set(read.get() + len));
        let mut bytes = vec![0; len];
        let mut file = self.file.as_ref().ok_or_else(|| StoreError::NotInitialized)?;
        file.seek(SeekFrom::Start(at))
            .and_then(|_| file.read_exact(&mut bytes))
            .map_err(|error| io::Error::new(error.kind(), format!("reading records.idx: {error}")))?;
        Ok(bytes)
    }

    fn offset_of(&self, id: u64) -> Result<Option<u64>> {
        Ok(self.find(id, None)?.map(|(_, row)| row.offset))
    }

    /// The row of a record ID, and which of `summaries` holds it. Where a log
    /// holds an ID twice, that is the later one, or the one at offset `at`.
    fn find(&self, id: u64, at: Option<u64>) -> Result<Option<(usize, Row)>> {
        for n in (0..=self.segments.len()).rev() {
            let segment = self.segments.get(n).unwrap_or(&self.tail);
            if segment.rows == 0
                || !(segment.first_id..=segment.last_id).contains(&id)
                || at.is_some_and(|at| !(segment.start..segment.end).contains(&at))
            {
                continue;
            }
            let is_it = |row: &Row| row.id == id && at.is_none_or(|at| row.offset == at);
            let row = if segment.ascending {
                self.search(n, segment, id)?.filter(is_it)
            } else {
                self.rows(n)?.iter().rev().copied().find(is_it)
            };
            if let Some(row) = row {
                return Ok(Some((n, row)));
            }
        }
        Ok(None)
    }

    /// The row of an ID in a segment whose IDs ascend. They bound its place
    /// from both ends: to one row where no ID is missing between them, and
    /// otherwise to as many more as there are IDs missing.
    fn search(&self, n: usize, segment: &Segment, id: u64) -> Result<Option<Row>> {
        let last = segment.rows as u64 - 1;
        let mut low = last.saturating_sub(segment.last_id - id);
        let mut high = last.min(id - segment.first_id) + 1;
        while low < high {
            let middle = (low + high) / 2;
            let row = self.row(n, middle)?;
            match row.id.cmp(&id) {
                Ordering::Less => low = middle + 1,
                Ordering::Greater => high = middle,
                Ordering::Equal => return Ok(Some(row)),
            }
        }
        Ok(None)
    }

    /// The rows of a type at or after the log offset `from`.
    fn rows_of_type(&self, record_type: &str, from: u64) -> Result<Vec<Row>> {
        let mut found = Vec::new();
        for (n, segment) in self.summaries().enumerate() {
            let kind = segment.types.iter().position(|kind| kind == record_type);
            if let Some(kind) = kind.filter(|_| segment.end > from) {
                let rows = self.rows(n)?;
                found.extend(rows.iter().filter(|row| row.kind as usize == kind && row.offset >= from));
            }
        }
        Ok(found)
    }

    fn naming(&self, id: u64, linked: bool) -> Result<Vec<RecordId>> {
        let mut found = Vec::new();
        for (n, segment) in self.summaries().enumerate() {
            if segment.links > 0 {
                let links = self.links(n)?;
                let naming = links.iter().filter(|link| link.named == id && link.linked == linked);
                found.extend(naming.map(|link| RecordId(link.by)));
            }
        }
        Ok(found)
    }
}

impl Segment {
    fn body_len(&self) -> u64 {
        self.rows as u64 * ROW_LEN as u64 + self.links as u64 * LINK_LEN as u64
    }

    fn file_end(&self) -> u64 {
        self.at + self.body_len()
    }
}

impl Row {
    fn decode(bytes: &[u8]) -> Result<Self> {
        check_seal(bytes)?;
        Ok(Self {
            id: u64_at(bytes, 0),
            offset: u64_at(bytes, 8),
            sequence: u64_at(bytes, 16),
            branch: u32_at(bytes, 24),
            kind: u32_at(bytes, 28),
        })
    }
}

impl Link {
    fn decode(bytes: &[u8]) -> Result<Self> {
        check_seal(bytes)?;
        Ok(Self { linked: bytes[0] != 0, named: u64_at(bytes, 1), by: u64_at(bytes, 9) })
    }
}

/// End the row or link that starts at `start` with its checksum.
fn seal(bytes: &mut Vec<u8>, start: usize) {
    let checksum = crc32fast::hash(&bytes[start..]);
    bytes.extend_from_slice(&checksum.to_le_bytes());
}

fn check_seal(bytes: &[u8]) -> Result<()> {
    let (body, checksum) = bytes.split_at(bytes.len() - 4);
    if crc32fast::hash(body) == u32_at(checksum, 0) {
        return Ok(());
    }
    Err(StoreError::Corruption(
        "records.idx was damaged after the store was opened. It is derived from records.log: \
         open the store again to rebuild it"
            .into(),
    ))
}

fn u64_at(bytes: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(bytes[at..at + 8].try_into().expect("8 bytes"))
}

fn u32_at(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(bytes[at..at + 4].try_into().expect("4 bytes"))
}

/// The leading segments of the file that are whole and follow each other,
/// and where they end.
fn read_segments(file: &File) -> (Vec<Segment>, u64) {
    let len = file.metadata().map_or(0, |metadata| metadata.len());
    let mut reader = BufReader::with_capacity(1 << 20, file);
    let (mut segments, mut at) = (Vec::<Segment>::new(), 0);
    while let Some(segment) = read_segment(&mut reader, at, len) {
        if segment.start != segments.last().map_or(0, |last| last.end) {
            break;
        }
        at = segment.file_end();
        segments.push(segment);
    }
    (segments, at)
}

fn read_segment(reader: &mut impl Read, at: u64, file_len: u64) -> Option<Segment> {
    let mut header = [0; HEADER_LEN];
    reader.read_exact(&mut header).ok()?;
    let (summary_len, body_len) = (u32_at(&header, 4) as u64, u32_at(&header, 8) as u64);
    let len = summary_len + body_len;
    // Bounds the allocation by the file's own size.
    if &header[..4] != SEGMENT_MAGIC || at + HEADER_LEN as u64 + len > file_len {
        return None;
    }
    let mut bytes = vec![0; len as usize];
    reader.read_exact(&mut bytes).ok()?;
    if crc32fast::hash(&bytes) != u32_at(&header, 12) {
        return None;
    }
    let mut segment: Segment = rmp_serde::from_slice(&bytes[..summary_len as usize]).ok()?;
    segment.at = at + HEADER_LEN as u64 + summary_len;
    (segment.rows > 0 && segment.body_len() == body_len).then_some(segment)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{PayloadEncoding, Timestamp};
    use tempfile::TempDir;

    /// Every record is this long in these tests' logs.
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

    fn add_all(index: &RecordIndex, log: &[Record], from: usize, save_every: usize) {
        for (n, record) in log.iter().enumerate().skip(from) {
            index.add(record, offset(n), offset(n + 1));
            index.save_past(u64::MAX, save_every, u64::MAX);
        }
    }

    fn matching(index: &RecordIndex, log: &[Record]) {
        index.keep_matching(offset(log.len()), |at| {
            let n = (at / LEN) as usize;
            Ok((log[n].clone(), offset(n + 1)))
        });
    }

    /// Every lookup gives what a walk of the whole log gives.
    fn assert_answers(index: &RecordIndex, log: &[Record]) {
        assert_eq!(index.count(), log.len());
        assert_eq!(index.end(), offset(log.len()));
        assert_eq!(index.max_id(), log.last().map_or(0, |record| record.id.0));
        for id in 0..70 {
            let id = RecordId(id);
            let at = log.iter().position(|record| record.id == id).map(offset);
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
        let log = log();
        assert_answers(&RecordIndex::in_memory(), &[]);
        for save_every in [1, 7, 59, 60, 1000] {
            let dir = TempDir::new().unwrap();
            let path = dir.path().join("records.idx");
            let index = RecordIndex::load(&path);
            add_all(&index, &log, 0, save_every);
            assert_answers(&index, &log);
            // A type's list is kept from its first request on.
            assert_answers(&index, &log);
            drop(index);

            // Read again from the file, and grown again after it.
            let index = RecordIndex::load(&path);
            matching(&index, &log);
            let covered = (index.end() / LEN) as usize;
            assert_eq!(covered, if save_every > 60 { 0 } else { 60 / save_every * save_every });
            assert_eq!(index.get_by_type("note").unwrap().len(), log[..covered].iter().filter(|r| r.record_type == "note").count());
            add_all(&index, &log, covered, save_every);
            assert_answers(&index, &log);
        }
    }

    // A failed append leaves an ID without a record.
    #[test]
    fn a_missing_id_does_not_make_a_lookup_read_the_segment() {
        let dir = TempDir::new().unwrap();
        let index = RecordIndex::load(dir.path().join("records.idx"));
        let ids: Vec<u64> = (1..4000).filter(|id| ![7, 1500, 1501].contains(id)).collect();
        let log: Vec<_> = ids.iter().map(|id| record(*id, 1, *id, "message", &[], &[])).collect();
        add_all(&index, &log, 0, log.len());
        assert_eq!(index.inner.lock().segments.len(), 1);
        for id in 0..4001 {
            BYTES_READ.with(|read| read.set(0));
            let at = ids.binary_search(&id).ok().map(offset);
            assert_eq!(index.get_offset_by_id(RecordId(id)).unwrap(), at, "{id}");
            assert!(BYTES_READ.with(|read| read.get()) <= 3 * ROW_LEN, "{id}");
        }
    }

    #[test]
    fn a_damaged_or_cut_file_keeps_the_whole_segments_before_the_damage() {
        let log = log();
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("records.idx");
        let ends: Vec<u64> = {
            let index = RecordIndex::load(&path);
            log.iter()
                .enumerate()
                .filter_map(|(n, record)| {
                    index.add(record, offset(n), offset(n + 1));
                    index.save_past(u64::MAX, 20, u64::MAX);
                    ((n + 1) % 20 == 0).then(|| index.inner.lock().file_len)
                })
                .collect()
        };
        let whole = std::fs::read(&path).unwrap();
        assert_eq!(*ends.last().unwrap(), whole.len() as u64);

        for at in 0..whole.len() {
            let good = ends.iter().filter(|end| **end <= at as u64).count();
            let mut flipped = whole.clone();
            flipped[at] ^= 0x10;
            for bytes in [&flipped, &whole[..at].to_vec()] {
                std::fs::write(&path, bytes).unwrap();
                let index = RecordIndex::load(&path);
                matching(&index, &log);
                assert_eq!(index.count(), good * 20, "byte {at}");
            }
        }

        // The next save writes over what the damage left.
        std::fs::write(&path, &whole[..whole.len() - 1]).unwrap();
        let index = RecordIndex::load(&path);
        matching(&index, &log);
        add_all(&index, &log, 40, 20);
        drop(index);
        assert_eq!(std::fs::read(&path).unwrap(), whole);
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

    #[test]
    fn damage_after_the_open_is_an_error_and_never_a_wrong_answer() {
        let log = log();
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("records.idx");
        add_all(&RecordIndex::load(&path), &log, 0, 25);
        let whole = std::fs::read(&path).unwrap();
        let load = || {
            std::fs::write(&path, &whole).unwrap();
            let index = RecordIndex::load(&path);
            matching(&index, &log);
            assert_eq!(index.count(), 50);
            index
        };
        let right: Vec<String> = lookups(&load()).into_iter().map(|found| found.unwrap()).collect();

        // 5 has no factor in common with either length, so this meets every
        // byte of a row and of a link.
        for at in (0..whole.len()).step_by(5) {
            let index = load();
            let mut flipped = whole.clone();
            flipped[at] ^= 0x10;
            std::fs::write(&path, flipped).unwrap();
            let mut refused = false;
            for (found, right) in lookups(&index).into_iter().zip(&right) {
                match found {
                    Ok(found) => assert_eq!(&found, right, "byte {at}"),
                    Err(StoreError::Corruption(_)) => refused = true,
                    Err(error) => panic!("byte {at}: {error:?}"),
                }
            }
            // The rest of a segment is in memory since the open.
            let is_read = index.inner.lock().segments.iter().any(|segment| (segment.at..segment.file_end()).contains(&(at as u64)));
            assert_eq!(refused, is_read, "byte {at}");
        }
    }

    #[test]
    fn an_index_of_another_log_is_not_used() {
        let log = log();
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("records.idx");
        add_all(&RecordIndex::load(&path), &log, 0, 20);

        // A shorter log, as an older copy of the store has: the segments it
        // can't hold go.
        let index = RecordIndex::load(&path);
        matching(&index, &log[..45]);
        assert_eq!(index.count(), 40);

        // The same shape, written at another time.
        let index = RecordIndex::load(&path);
        let mut other = log.clone();
        other[59].timestamp = Timestamp(5);
        matching(&index, &other);
        assert_eq!((index.count(), index.end()), (0, 0));

        // A log whose record there can't be read.
        let index = RecordIndex::load(&path);
        index.keep_matching(offset(60), |_| Err(StoreError::InvalidFormat("no record".into())));
        assert_eq!((index.count(), index.end()), (0, 0));
    }

    #[test]
    fn records_past_the_logs_last_fsync_are_not_saved() {
        let log = log();
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("records.idx");
        let index = RecordIndex::load(&path);
        index.add(&log[0], 0, LEN);
        index.save_past(LEN - 1, 1, 0);
        assert!(!path.exists());
        index.save_past(LEN, 1, 0);
        assert!(path.exists());
    }

    #[test]
    fn rows_that_cannot_be_saved_stay_in_memory() {
        let log = log();
        let dir = TempDir::new().unwrap();
        // A directory in the file's place fails every save.
        let path = dir.path().join("records.idx");
        std::fs::create_dir(&path).unwrap();
        let index = RecordIndex::load(&path);
        add_all(&index, &log, 0, 5);
        assert_answers(&index, &log);
    }
}
