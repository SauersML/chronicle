//! Names the new text of a value where the log already holds it.
//!
//! A request's body is made of messages, and each of them got a record of its
//! own before the request was sent. So what a body adds to the one before it
//! mostly stands in the records between the two, and its patch can say where
//! (`PatchStep::From`) instead of storing it again.

use super::blob_text::{goes_on, name_blobs};
use super::chain_walk::{ChainWalk, Reach, Step};
use super::patch::{alone, apply, brought, check, copies, gives, named, size, with_sources, with_text, Blocks, Limits, Source, Steps};
use crate::error::{Result, StoreError};
use crate::records::RecordLog;
use crate::types::{Patch, PatchStep, RecordId, StateOperation, StateUpdateRecord};
use std::collections::{HashMap, HashSet};
use std::ops::Range;

/// The shortest text that a step names. Shorter text is stored again.
const SHORTEST: usize = 128;

/// How far back from the log's end records are looked at. Every match of 120
/// made-up requests was within it, and 98.6 % within a quarter of it.
const FARTHEST: u64 = 1 << 20;

impl Patch {
    /// `Patch::between`, which also names what the records from `offset` on
    /// brought, and blobs. `own` is the ID that its own record gets.
    pub(crate) fn naming(
        log: &RecordLog,
        offset: u64,
        own: RecordId,
        old: &[u8],
        new: &[u8],
        before: Option<&Patch>,
        limits: Limits,
    ) -> Option<Patch> {
        let entries = Entries::since(log, offset).unwrap_or_default();
        let read = |patch| with_text(log, own, patch).ok();
        // A fault here costs a larger record and never a value.
        Patch::made(old, new, before, limits, &entries, read).or_else(|| Patch::between(old, new, before, limits))
    }

    /// This patch as one that copies nothing from the value before it, which
    /// the update at `head` holds. A read ends with it as with a whole value.
    ///
    /// It names what the patches since the last whole value named, and what
    /// that value named if it's such a patch too. Text that stands only in
    /// them is stored again, or named where it's a blob's. So nothing names a
    /// patch or a whole value, and damage to one ends here. What's left of a
    /// message (`mostly`) or of a blob is stored again too.
    /// `None` where it would take as much as the value, or where a text can't
    /// be read.
    pub(crate) fn alone(self, log: &RecordLog, head: u64, own: RecordId) -> Option<Patch> {
        let mut parts = vec![self.steps];
        for steps in ChainWalk::decoding(log, head, None, |record, _, _| {
            let update = StateUpdateRecord::decode(record)?;
            let steps = match update.operation {
                StateOperation::Set(value) | StateOperation::Snapshot(value) => vec![PatchStep::Insert(value)],
                StateOperation::Patch(patch) => check(&patch, record.id).map(|()| patch.steps)?,
                _ => return Err(StoreError::InvalidOperation("only a whole value can be patched".into())),
            };
            let reach = if copies(&steps) { Reach::Patch } else { Reach::Whole };
            Ok(Step { prev: update.prev_update_offset, reach, value: steps })
        }) {
            parts.push(steps.ok()?);
        }
        parts.reverse();
        let alone = Patch { steps: alone(&parts).ok()?, patch_sum: 0, patches: 0, ..self };
        let (read, lens) = with_sources(log, own, alone.clone()).ok()?;
        let mostly = mostly(&alone.steps, &lens);
        let value = apply(&[], std::slice::from_ref(&read)).ok()?;
        let mut out = Steps::default();
        let mut end = 0;
        for (step, text) in alone.steps.into_iter().zip(&read.steps) {
            let start = end;
            end += gives(&step) as usize;
            let keep = named(&step).is_some_and(|(source, _, _, len)| match source {
                Source::Record(_) => mostly.contains(&source),
                // All of its text, and not as a part of a longer one.
                Source::Blob(_) => lens[&source] == [len] && !goes_on(&value, start) && !goes_on(&value, end),
            });
            out.add(if keep { step } else { text.clone() });
        }
        let steps = name_blobs(log, &[], &value, out.steps);
        (steps.iter().map(size).sum::<u64>() < alone.len).then_some(Patch { steps, ..alone })
    }
}

/// The sources of which `steps` take more than half of every text. `lens` are
/// the lengths of the texts that each has.
///
/// The others are what a value kept of a message that has left it, such as
/// what every message starts with, or a passage that a summary quotes. For
/// that the value shouldn't need its record. One checksum covers a record, so
/// a message that has left counts too if it shares its record with one that
/// hasn't.
fn mostly(steps: &[PatchStep], lens: &HashMap<Source, Vec<u64>>) -> HashSet<Source> {
    let mut parts: HashMap<_, Vec<Range<u64>>> = HashMap::new();
    for step in steps {
        if let Some((source, item, at, len)) = named(step) {
            parts.entry((source, item)).or_default().push(at..at + len);
        }
    }
    let mut taken = |entry| {
        let mut parts = parts.remove(&entry).unwrap_or_default();
        parts.sort_by_key(|part| part.start);
        let mut end = 0;
        let new = parts.iter().map(|part| {
            let from = part.start.max(end);
            end = end.max(part.end);
            end - from
        });
        new.sum::<u64>()
    };
    let mut most = |source, lens: &[u64]| (0..).zip(lens).all(|(item, len)| *len == 0 || taken((source, item)) * 2 > *len);
    lens.iter().filter(|(source, lens)| most(**source, lens)).map(|(source, _)| *source).collect()
}

/// What some records brought to the log, one entry behind the other.
#[derive(Default)]
pub(super) struct Entries<'a> {
    /// The log that they're from.
    log: Option<&'a RecordLog>,
    bytes: Vec<u8>,
    entries: Vec<Entry>,
}

struct Entry {
    record: RecordId,
    item: u32,
    /// Where it is in `bytes`.
    at: Range<usize>,
}

impl<'a> Entries<'a> {
    /// Those of the records from `offset` on. Of two equal texts, the later
    /// one is found.
    fn since(log: &'a RecordLog, offset: u64) -> Result<Self> {
        let mut entries = Entries { log: Some(log), ..Entries::default() };
        for record in log.last_records(offset, FARTHEST)? {
            for (item, entry) in brought(&record).unwrap_or_default().iter().enumerate() {
                entries.push(record.id, item as u32, entry);
            }
        }
        Ok(entries)
    }

    fn push(&mut self, record: RecordId, item: u32, entry: &[u8]) {
        if entry.len() >= SHORTEST {
            let start = self.bytes.len();
            self.bytes.extend_from_slice(entry);
            self.entries.push(Entry { record, item, at: start..self.bytes.len() });
        }
    }

    /// `steps`, which make `value` of `old`, with the blobs named that the log
    /// reads.
    pub(super) fn name_blobs(&self, old: &[u8], value: &[u8], steps: Vec<PatchStep>) -> Vec<PatchStep> {
        match self.log {
            Some(log) => name_blobs(log, old, value, steps),
            None => steps,
        }
    }

    /// How long the longest one is.
    pub(super) fn longest(&self) -> usize {
        self.entries.iter().map(|entry| entry.at.len()).max().unwrap_or(0)
    }

    /// The steps that give `text`: names where it stands in an entry, and the
    /// text itself elsewhere.
    pub(super) fn name_in(&self, text: &[u8]) -> Vec<PatchStep> {
        let mut found = Steps::default();
        // Without a limit there is always a way.
        let _ = Blocks::of(&self.bytes, 0..self.bytes.len()).steps_to(text, u64::MAX, &mut found);
        let mut out = Steps::default();
        for step in found.steps {
            match step {
                PatchStep::Copy(from, len) => self.name(from as usize..(from + len) as usize, &mut out),
                step => out.add(step),
            }
        }
        out.steps
    }

    /// Add the steps that give `bytes[part]`, one for each entry it reaches
    /// into.
    fn name(&self, part: Range<usize>, out: &mut Steps) {
        let first = self.entries.partition_point(|entry| entry.at.end <= part.start);
        for Entry { record, item, at } in self.entries[first..].iter().take_while(|entry| entry.at.start < part.end) {
            let within = part.start.max(at.start)..part.end.min(at.end);
            out.add(if within.len() < SHORTEST {
                PatchStep::Insert(self.bytes[within].to_vec())
            } else {
                let (at, len) = ((within.start - at.start) as u64, within.len() as u64);
                PatchStep::From { record: *record, item: *item, at, len }
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{BranchId, RecordInput, Sequence};
    use proptest::prelude::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    /// Two of `texts` in each record, the first record being 10.
    fn entries(texts: &[&[u8]]) -> Entries<'static> {
        let mut entries = Entries::default();
        for (i, text) in texts.iter().enumerate() {
            entries.push(RecordId(i as u64 / 2 + 10), i as u32 % 2, text);
        }
        entries
    }

    /// `steps` with the text back in them that they name in `entries(texts)`.
    fn read(steps: Vec<PatchStep>, texts: &[&[u8]]) -> Vec<PatchStep> {
        let text = |step| match step {
            PatchStep::From { record, item, at, len } => {
                assert!(len as usize >= SHORTEST);
                let entry = texts[(record.0 as usize - 10) * 2 + item as usize];
                PatchStep::Insert(entry[at as usize..(at + len) as usize].to_vec())
            }
            step => step,
        };
        let mut out = Steps::default();
        steps.into_iter().map(text).for_each(|step| out.add(step));
        out.steps
    }

    fn words(seed: usize, count: usize) -> Vec<u8> {
        (0..count).map(|i| format!("word-{} ", (seed + i) * 7919)).collect::<String>().into_bytes()
    }

    #[test]
    fn a_message_is_named_where_its_entry_holds_it() {
        let (question, answer) = (words(0, 40), words(500, 60));
        let items = [
            &[b"{\"t\":\"", &question[..], b"\"}"].concat()[..],
            b"\"short\"",
            &[&b"{\"from\":\"a\",\"t\":\""[..], &answer, b"\"}"].concat(),
        ];
        let text = [b"{\"text\":\"", &question[..], b"\"},{\"text\":\"", &answer, b"\"}]"].concat();
        let named = entries(&items).name_in(&text);
        assert_eq!(read(named.clone(), &items), [PatchStep::Insert(text)]);
        // With the `t":"` before each text and the `"}` after it, which both have.
        let expected = vec![
            PatchStep::Insert(b"{\"tex".to_vec()),
            PatchStep::From { record: RecordId(10), item: 0, at: 2, len: question.len() as u64 + 6 },
            PatchStep::Insert(b",{\"tex".to_vec()),
            PatchStep::From { record: RecordId(11), item: 0, at: 13, len: answer.len() as u64 + 6 },
            PatchStep::Insert(b"]".to_vec()),
        ];
        assert_eq!(named, expected);
    }

    #[test]
    fn text_that_no_entry_holds_stays() {
        let (text, other) = (words(0, 50), words(900, 50));
        for texts in [vec![], vec![&other[..]]] {
            assert_eq!(entries(&texts).name_in(&text), [PatchStep::Insert(text.clone())]);
        }
    }

    /// Where a message takes the place of one with the same text, or stands
    /// beside it, the value names the new one's own record. So it doesn't need
    /// the other's once that message has left.
    #[test]
    fn a_new_message_is_named_though_the_value_before_has_its_text() {
        let (front, same, rest) = (words(0, 300), words(1_000, 200), words(2_000, 300));
        let [first, second] = [b"first: ", b"other: "].map(|lead| [&lead[..], &same].concat());
        let old = [&front[..], &first, &rest].concat();
        for new in [[&front[..], &second, &rest].concat(), [&front[..], &first, &second, &rest].concat()] {
            let texts = [&second[..]];
            let back = |patch: Patch| Some(Patch { steps: read(patch.steps.clone(), &texts), ..patch });
            let patch = Patch::made(&old, &new, None, Limits::default(), &entries(&texts), back).unwrap();
            let text = new.windows(second.len()).position(|part| part == second).unwrap() + 7;
            let mut at = 0;
            for step in &patch.steps {
                let (len, named) = (gives(step) as usize, named(step).is_some());
                assert!(named || at + len <= text || at >= text + same.len(), "{:?}", patch.steps);
                at += len;
            }
            assert!(patch.patch_sum < 600, "all else is copied: {:?}", patch.steps);
        }
    }

    #[test]
    fn a_text_is_named_only_where_its_id_leads_to_it() {
        let dir = tempfile::TempDir::new().unwrap();
        let log = |name: &str| RecordLog::open(dir.path().join(name)).unwrap();
        let texts: Vec<Vec<u8>> = (0..4).map(|n| words(n * 100, 20)).collect();
        let fill = |log: &RecordLog| -> Vec<u64> {
            let input = |text: &Vec<u8>| RecordInput::raw("message", text.clone());
            (1..).zip(&texts).map(|(n, text)| log.append(input(text), BranchId(1), Sequence(n)).unwrap().1).collect()
        };
        let (right, wrong) = (log("right"), log("wrong"));
        let places = fill(&right);
        assert_eq!(places, fill(&wrong));
        let offset = places[2];
        let find = move |places: &[u64], id: RecordId| Ok(places.get((id.0 as usize).wrapping_sub(1)).copied());
        let turned = [places[0], places[1], places[3], places[2]];
        right.find_with(move |id| find(&places, id));
        wrong.find_with(move |id| find(&turned, id));

        let old = words(5_000, 500);
        let new = [&old[..], &texts.concat()].concat();
        let patch = |log| Patch::naming(log, offset, RecordId(5), &old, &new, None, Limits::default()).unwrap();
        let copy = PatchStep::Copy(0, old.len() as u64);
        assert_eq!(patch(&wrong).steps, [copy.clone(), PatchStep::Insert(texts.concat())]);
        let from = |record: u64, text: &[u8]| PatchStep::From { record: RecordId(record), item: 0, at: 0, len: text.len() as u64 };
        // The records before the offset aren't looked at.
        let stored = PatchStep::Insert(texts[..2].concat());
        assert_eq!(patch(&right).steps, [copy, stored, from(3, &texts[2]), from(4, &texts[3])]);
        assert!(patch(&right).patch_sum + texts[2].len() as u64 + texts[3].len() as u64 == patch(&wrong).patch_sum + 2 * 40);
    }

    #[test]
    fn a_record_is_read_once_for_a_value() {
        let dir = tempfile::TempDir::new().unwrap();
        let log = RecordLog::open(dir.path().join("records.log")).unwrap();
        let texts = [words(0, 40), words(500, 40)];
        let input = |text: &Vec<u8>| RecordInput::raw("message", text.clone());
        let places = texts.each_ref().map(|text| log.append(input(text), BranchId(1), Sequence(1)).unwrap().1);
        let reads = Arc::new(AtomicUsize::new(0));
        let counted = Arc::clone(&reads);
        log.find_with(move |id| {
            counted.fetch_add(1, Ordering::Relaxed);
            Ok(places.get(id.0 as usize - 1).copied())
        });
        // Its pieces stand in the two by turns.
        let steps = (0..20).map(|n| PatchStep::From { record: RecordId(n % 2 + 1), item: 0, at: 10 * n, len: 10 }).collect();
        let patch = Patch { len: 200, crc32: 0, patch_sum: 0, patches: 1, item_count: None, steps };
        let pieces: Vec<_> = (0..20).map(|n| PatchStep::Insert(texts[n % 2][10 * n..10 * n + 10].to_vec())).collect();
        assert_eq!(with_text(&log, RecordId(3), patch).unwrap().steps, pieces);
        assert_eq!(reads.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn a_value_keeps_the_names_of_records_it_has_most_of() {
        let from = |record: u64, item, at, len| PatchStep::From { record: RecordId(record), item, at, len };
        let kept = |steps: &[PatchStep], lens: &[u64]| mostly(steps, &HashMap::from([(Source::Record(RecordId(1)), lens.to_vec())])).len() == 1;
        assert!(kept(&[from(1, 0, 0, 90)], &[100]));
        assert!(!kept(&[from(1, 0, 0, 50), PatchStep::Insert(b"x".to_vec())], &[100]));
        // Most of it, in two parts.
        assert!(kept(&[from(1, 0, 60, 40), from(1, 0, 0, 30)], &[100]));
        // The same part three times.
        assert!(!kept(&[from(1, 0, 10, 40), from(1, 0, 10, 40), from(1, 0, 20, 30)], &[100]));
        // Two messages in one record: both, and only the longer or the shorter.
        assert!(kept(&[from(1, 0, 0, 100), from(1, 1, 0, 900)], &[100, 900]));
        assert!(!kept(&[from(1, 1, 0, 900)], &[100, 900]));
        assert!(!kept(&[from(1, 0, 0, 100)], &[100, 900]));
        // An empty one can't be named, and nothing of it can be missing.
        assert!(kept(&[from(1, 1, 0, 90)], &[0, 100]));
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(300))]
        #[test]
        fn the_steps_give_the_text(
            texts in proptest::collection::vec(proptest::collection::vec(0u8..3, 0..400), 0..6),
            parts in proptest::collection::vec((0usize..6, 0usize..400, 0usize..300), 0..20),
        ) {
            let texts: Vec<&[u8]> = texts.iter().map(Vec::as_slice).collect();
            let text: Vec<u8> = parts.into_iter().flat_map(|(i, from, len)| {
                let source = texts.get(i).copied().unwrap_or(b"text that is in no entry");
                let from = from.min(source.len());
                source[from..(from + len).min(source.len())].to_vec()
            }).collect();
            let back = read(entries(&texts).name_in(&text), &texts);
            prop_assert_eq!(back, if text.is_empty() { vec![] } else { vec![PatchStep::Insert(text)] });
        }
    }
}
