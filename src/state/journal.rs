//! `state.journal`: what changed in the state index since `state.bin` was
//! written, so that a save writes the heads that moved and not all of them.
//!
//! ```text
//! SJL\0 | version | number u64 | checksum of state.bin u32 | CRC-32 of these
//! then lines:  LNE\0 | length u32 | CRC-32 u32 | MessagePack `Line`
//! ```
//!
//! Every number is little-endian. A line's checksum starts from the header's
//! and the line's place, so a line of another journal, or one that stands
//! elsewhere, doesn't pass. A line is written once the one before it is
//! synced: a tear can only be in the last one, which then never counted.

use super::manager::StateChainHead;
use crate::atomic_file::{sync_directory_of, Checkpoint};
use crate::error::{Result, StoreError};
use crate::types::{BranchId, StateStrategy};
use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

const MAGIC: &[u8; 4] = b"SJL\0";
const VERSION: u8 = 1;
const HEADER: usize = 4 + 1 + 8 + 4 + 4;
const LINE_MAGIC: &[u8; 4] = b"LNE\0";
const LINE_HEADER: usize = 4 + 4 + 4;

/// The size up to which a journal grows beside a smaller `state.bin`.
const MIN_LIMIT: u64 = 1 << 16;

/// Ends a `state.bin` that a journal may continue.
const BASE_MAGIC: &[u8; 4] = b"SJB\0";
const BASE_LEN: usize = 4 + 8 + 8 + 4;

/// Which `state.bin` a journal continues.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Base {
    /// One more with every `state.bin` that the store writes.
    pub number: u64,
    /// See `Line::next_branch`.
    pub next_branch: u64,
    /// CRC-32 of all that `state.bin` holds before this section, and of the
    /// two numbers.
    checksum: u32,
}

impl Base {
    /// The base of a `state.bin` that holds `before` and then its section.
    pub fn new(number: u64, next_branch: u64, before: &[&[u8]]) -> Self {
        let mut hasher = crc32fast::Hasher::new();
        for bytes in before {
            hasher.update(bytes);
        }
        hasher.update(&number.to_le_bytes());
        hasher.update(&next_branch.to_le_bytes());
        Self { number, next_branch, checksum: hasher.finalize() }
    }

    pub fn section(self) -> [u8; BASE_LEN] {
        let mut bytes = [0; BASE_LEN];
        bytes[..4].copy_from_slice(BASE_MAGIC);
        bytes[4..12].copy_from_slice(&self.number.to_le_bytes());
        bytes[12..20].copy_from_slice(&self.next_branch.to_le_bytes());
        bytes[20..].copy_from_slice(&self.checksum.to_le_bytes());
        bytes
    }

    /// The base in `section`, which ends the `state.bin` at `path` after
    /// `before`. `None` without such a section.
    pub fn read(section: &[u8], before: &[&[u8]], path: &Path) -> Result<Option<Self>> {
        let Some(fields) = section.strip_prefix(BASE_MAGIC.as_slice()).filter(|rest| rest.len() == BASE_LEN - 4) else {
            return Ok(None);
        };
        let base = Self::new(u64_at(fields, 0), u64_at(fields, 8), before);
        if base.checksum != u32_at(fields, 16) {
            return Err(StoreError::Corruption(format!("{} is damaged: its checksum doesn't match", path.display())));
        }
        Ok(Some(base))
    }
}

/// What one save adds.
#[derive(Debug, Serialize, Deserialize)]
pub(super) struct Line {
    /// The ID the next new branch gets. `branches.bin` is saved after the
    /// line, so one that has given out more names a branch this doesn't know.
    pub next_branch: u64,
    /// Branches whose heads are gone.
    pub gone: Vec<BranchId>,
    pub heads: Vec<(BranchId, String, StateChainHead, Option<bool>)>,
    /// `None` for a strategy taken back.
    pub strategies: Vec<(String, Option<StateStrategy>)>,
    /// The reading (`COUNT_CHECK_VERSION`) behind the heads' checks.
    pub checks: u8,
}

/// A journal that continues the `state.bin` on the disk.
#[derive(Debug)]
pub(super) struct Journal {
    path: PathBuf,
    base: Base,
    /// The end of its last line; 0 until it has one.
    end: u64,
    /// Open for writing once this store has added a line.
    file: Option<File>,
}

impl Journal {
    /// The journal of a `state.bin` just written. A file of an earlier one
    /// stays until the first line replaces it.
    pub fn new(path: PathBuf, base: Base) -> Self {
        Self { path, base, end: 0, file: None }
    }

    /// The journal beside a `state.bin` with `base`, and its lines. No
    /// journal comes back where the last line is torn: the next save writes
    /// `state.bin` whole.
    pub fn load(path: PathBuf, base: Option<Base>) -> Result<(Option<Self>, Vec<Line>)> {
        let bytes = match fs::read(&path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return Ok((base.map(|base| Self::new(path, base)), Vec::new()));
            }
            Err(error) => return Err(error.into()),
        };
        let refuse = |what: String| Err(StoreError::Corruption(format!("{} {what}", path.display())));
        if bytes.len() < HEADER || &bytes[..4] != MAGIC {
            return refuse("isn't a journal of state.bin".into());
        }
        if bytes[4] != VERSION {
            return refuse(format!("has version {}, which this release doesn't read", bytes[4]));
        }
        if crc32fast::hash(&bytes[..HEADER - 4]) != u32_at(&bytes, HEADER - 4) {
            return refuse("is damaged: its header's checksum doesn't match".into());
        }
        let (number, checksum) = (u64_at(&bytes, 5), u32_at(&bytes, 13));
        let base = match base {
            Some(base) if (number, checksum) == (base.number, base.checksum) => base,
            // Left by a save that wrote the next state.bin, which holds all of it.
            Some(base) if number < base.number => return Ok((Some(Self::new(path, base)), Vec::new())),
            _ => {
                return refuse(
                    "continues another state.bin than the one beside it, so states may be missing there. Restore \
                     the two files together"
                        .into(),
                )
            }
        };
        let mut lines = Vec::new();
        let mut at = HEADER;
        while at < bytes.len() {
            let Some(body) = line_at(&bytes, at, base) else {
                if let Some(next) = (at + 1..bytes.len()).find(|&next| line_at(&bytes, next, base).is_some()) {
                    return refuse(format!("is damaged at byte {at}: a whole line follows at byte {next}"));
                }
                tracing::warn!(
                    path = %path.display(),
                    at,
                    dropped = bytes.len() - at,
                    "the last line of the state journal is torn: a save that never finished"
                );
                return Ok((None, lines));
            };
            lines.push(rmp_serde::from_slice(body).map_err(|error| {
                StoreError::Deserialization(format!("{} at byte {at}: {error}", path.display()))
            })?);
            at += LINE_HEADER + body.len();
        }
        Ok((Some(Self { path, base, end: at as u64, file: None }), lines))
    }

    /// Whether the file is there as this store left it.
    pub fn is_there(&self) -> bool {
        self.end == 0 || fs::metadata(&self.path).is_ok_and(|found| found.is_file() && found.len() == self.end)
    }

    /// Whether `line` still fits beside a `state.bin` of `saved` bytes. Past
    /// its size a new `state.bin` costs no more than the lines did.
    pub fn has_room(&self, line: &[u8], saved: u64) -> bool {
        self.end + (LINE_HEADER + line.len()) as u64 <= saved.max(MIN_LIMIT)
    }

    /// Add an encoded `Line` and sync it. After an error the line may be on
    /// the disk or not, so this journal can't go on.
    pub fn append(mut self, line: &[u8]) -> Result<Self> {
        if self.end == 0 {
            let header = header(self.base);
            let framed = framed(line, HEADER, self.base);
            let checkpoint = Checkpoint::default();
            checkpoint.save(&self.path, &[&header, &framed])?;
            self.end = (HEADER + framed.len()) as u64;
            return Ok(self);
        }
        let framed = framed(line, self.end as usize, self.base);
        let mut file = match self.file.take() {
            Some(file) => file,
            None => OpenOptions::new().read(true).write(true).open(&self.path)?,
        };
        file.seek(SeekFrom::Start(self.end))?;
        file.write_all(&framed)?;
        fsync(&file)?;
        self.end += framed.len() as u64;
        self.file = Some(file);
        Ok(self)
    }

    /// Sync the lines and the name of a journal that was loaded: the process
    /// that wrote them may have died before it did.
    pub fn sync(&self) -> io::Result<()> {
        if self.end > 0 {
            OpenOptions::new().read(true).write(true).open(&self.path)?.sync_all()?;
            sync_directory_of(&self.path)?;
        }
        Ok(())
    }
}

#[cfg(test)]
thread_local! {
    /// How many of the next fsyncs of an added line fail.
    pub(crate) static JOURNAL_FSYNC_FAILURES: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

fn fsync(file: &File) -> io::Result<()> {
    #[cfg(test)]
    if JOURNAL_FSYNC_FAILURES.with(|failures| failures.replace(failures.get().saturating_sub(1)) > 0) {
        return Err(io::Error::other("injected fsync failure"));
    }
    file.sync_all()
}

fn header(base: Base) -> [u8; HEADER] {
    let mut bytes = [0; HEADER];
    bytes[..4].copy_from_slice(MAGIC);
    bytes[4] = VERSION;
    bytes[5..13].copy_from_slice(&base.number.to_le_bytes());
    bytes[13..17].copy_from_slice(&base.checksum.to_le_bytes());
    let checksum = crc32fast::hash(&bytes[..HEADER - 4]);
    bytes[HEADER - 4..].copy_from_slice(&checksum.to_le_bytes());
    bytes
}

fn checksum(body: &[u8], at: usize, base: Base) -> u32 {
    let mut hasher = crc32fast::Hasher::new();
    hasher.update(&header(base));
    hasher.update(&(at as u64).to_le_bytes());
    hasher.update(body);
    hasher.finalize()
}

fn framed(body: &[u8], at: usize, base: Base) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(LINE_HEADER + body.len());
    bytes.extend_from_slice(LINE_MAGIC);
    bytes.extend_from_slice(&(body.len() as u32).to_le_bytes());
    bytes.extend_from_slice(&checksum(body, at, base).to_le_bytes());
    bytes.extend_from_slice(body);
    bytes
}

fn line_at(bytes: &[u8], at: usize, base: Base) -> Option<&[u8]> {
    let rest = bytes[at..].strip_prefix(LINE_MAGIC.as_slice()).filter(|rest| rest.len() >= LINE_HEADER - 4)?;
    let body = rest[8..].get(..u32_at(rest, 0) as usize)?;
    (checksum(body, at, base) == u32_at(rest, 4)).then_some(body)
}

fn u32_at(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap())
}

fn u64_at(bytes: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(bytes[at..at + 8].try_into().unwrap())
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: Base = Base { number: 7, next_branch: 2, checksum: 99 };

    fn line(next_branch: u64) -> Vec<u8> {
        let line = Line { next_branch, gone: vec![], heads: vec![], strategies: vec![], checks: 1 };
        rmp_serde::to_vec(&line).unwrap()
    }

    /// A journal of three lines, and where each ends.
    fn three(path: &Path) -> Vec<u64> {
        let mut journal = Journal::new(path.to_path_buf(), BASE);
        let mut ends = Vec::new();
        for n in 1..=3 {
            journal = journal.append(&line(n)).unwrap();
            ends.push(journal.end);
        }
        ends
    }

    fn read(path: &Path) -> Result<(bool, Vec<u64>)> {
        let (journal, lines) = Journal::load(path.to_path_buf(), Some(BASE))?;
        Ok((journal.is_some(), lines.iter().map(|line| line.next_branch).collect()))
    }

    #[test]
    fn a_journal_cut_anywhere_gives_the_lines_before_the_cut() {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("state.journal");
        let ends = three(&path);
        let whole = fs::read(&path).unwrap();
        assert_eq!(read(&path).unwrap(), (true, vec![1, 2, 3]));
        for cut in HEADER + 1..whole.len() {
            fs::write(&path, &whole[..cut]).unwrap();
            let kept: Vec<u64> = (1..=3).filter(|n| ends[*n as usize - 1] <= cut as u64).collect();
            assert_eq!(read(&path).unwrap(), (ends.contains(&(cut as u64)), kept), "cut at {cut}");
        }
    }

    #[test]
    fn damage_before_a_whole_line_is_refused_and_in_the_last_one_drops_it() {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("state.journal");
        let ends = three(&path);
        let whole = fs::read(&path).unwrap();
        for at in 0..whole.len() {
            let mut bytes = whole.clone();
            bytes[at] ^= 1;
            fs::write(&path, &bytes).unwrap();
            if at as u64 >= ends[1] {
                assert_eq!(read(&path).unwrap(), (false, vec![1, 2]), "byte {at}");
            } else {
                assert!(read(&path).is_err(), "byte {at}");
            }
        }
    }

    #[test]
    fn a_changed_byte_of_a_state_bin_or_its_section_is_found() {
        let whole = [b"heads".as_slice(), &Base::new(3, 4, &[b"heads"]).section()].concat();
        let read = |bytes: &[u8]| Base::read(&bytes[5..], &[&bytes[..5]], Path::new("state.bin"));
        assert_eq!(read(&whole).unwrap(), Some(Base::new(3, 4, &[b"heads"])));
        for at in (0..whole.len()).filter(|at| !(5..9).contains(at)) {
            let mut bytes = whole.clone();
            bytes[at] ^= 1;
            assert!(read(&bytes).is_err(), "byte {at}");
        }
    }

    #[test]
    fn a_journal_counts_only_beside_its_own_state_bin() {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("state.journal");
        three(&path);
        let beside = |base| Journal::load(path.clone(), base).map(|(_, lines)| lines.len());
        assert_eq!(beside(Some(BASE)).unwrap(), 3);
        assert_eq!(beside(Some(Base { number: 8, checksum: 1, ..BASE })).unwrap(), 0, "a later state.bin holds it all");
        for other in [None, Some(Base { number: 6, ..BASE }), Some(Base { checksum: 98, ..BASE })] {
            assert!(beside(other).unwrap_err().to_string().contains("another state.bin"), "{other:?}");
        }
    }
}
