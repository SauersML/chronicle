//! Names the images of a value where the store already holds them as blobs.
//!
//! A message keeps an image as a blob, and a request has the same bytes as
//! base64. A blob is found by the hash of its bytes, so what looks like base64
//! is decoded and looked up, and nothing here knows how a message or a request
//! is written.

use super::patch::{cut, gives, Steps};
use crate::records::RecordLog;
use crate::types::{Hash, PatchStep};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use std::ops::Range;

/// The shortest base64 that is looked up. Shorter text is stored again.
const SHORTEST: usize = 1024;

/// `steps`, which make `value` of `old`, naming each blob whose base64 they would
/// store, take out of a longer one or put together from several. Images of one
/// program begin alike, and a file that grew begins with what it was. So where
/// one takes another's place, the value would else go on to need both. A blob is
/// named whole.
pub(super) fn name_blobs(log: &RecordLog, old: &[u8], value: &[u8], steps: Vec<PatchStep>) -> Vec<PatchStep> {
    let mut blobs = blobs_in(log, old, value, &steps).into_iter().peekable();
    if blobs.peek().is_none() {
        return steps;
    }
    let mut out = Steps::default();
    // `out` gives `value[..given]`, and `step` starts at `start`.
    let (mut given, mut start) = (0, 0);
    for step in steps {
        let end = start + gives(&step) as usize;
        while given < end {
            if let Some((part, hash)) = blobs.next_if(|(part, _)| part.start == given) {
                out.add(PatchStep::Blob { hash, at: 0, len: part.len() as u64 });
                given = part.end;
            } else {
                let next = blobs.peek().map_or(end, |(part, _)| part.start.min(end));
                out.add(cut(&step, given - start..next - start));
                given = next;
            }
        }
        start = end;
    }
    out.steps
}

/// Where `value` has the base64 of a blob of which a step inserts some, which
/// more than one step gives, or which is only a part of a text in `old`.
fn blobs_in(log: &RecordLog, old: &[u8], value: &[u8], steps: &[PatchStep]) -> Vec<(Range<usize>, Hash)> {
    let mut found = Vec::new();
    // `value[..looked]` has been looked at, and `step` starts at `start`.
    let (mut looked, mut start) = (0, 0);
    for step in steps {
        let end = start + gives(step) as usize;
        let looks = match *step {
            PatchStep::Insert(_) => [start..end, end..end],
            // Only an end that a text goes on across, in `value` or in `old`.
            _ => {
                let [begins, ends] = [0, end - start].map(|at| {
                    let in_old = matches!(*step, PatchStep::Copy(from, _) if goes_on(old, from as usize + at));
                    usize::from(in_old || goes_on(value, start + at))
                });
                [start..start + begins, end - ends..end]
            }
        };
        start = end;
        for look in looks {
            let mut from = look.start.max(looked);
            while let Some(skipped) = value[from.min(look.end)..look.end].iter().position(is_base64) {
                let inside = from + skipped;
                // It may begin in a step before this one, and end in one after it.
                let before = value[looked..inside].iter().rev().take_while(|byte| is_base64(byte)).count();
                let after = value[inside..].iter().take_while(|byte| is_base64(byte)).count();
                let padding = value[inside + after..].iter().take(2).take_while(|byte| **byte == b'=').count();
                let part = inside - before..inside + after + padding;
                (looked, from) = (part.end, part.end);
                if part.len() >= SHORTEST {
                    found.extend(blob_of(log, &value[part.clone()]).map(|hash| (part, hash)));
                }
            }
        }
    }
    found
}

fn is_base64(byte: &u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/')
}

/// Whether a text of base64 in `value` goes on across `at`.
pub(super) fn goes_on(value: &[u8], at: usize) -> bool {
    at > 0 && value.get(at - 1..=at).is_some_and(|both| both.iter().all(is_base64))
}

/// The blob whose base64 `text` is, if the store holds it, it reads and a
/// power cut leaves it.
fn blob_of(log: &RecordLog, text: &[u8]) -> Option<Hash> {
    // Only the one spelling that encoding gives decodes.
    let content = STANDARD.decode(text).ok()?;
    let hash = Hash::from_bytes(&content);
    (log.read_blob(&hash).ok()?? == content && log.may_name(&hash)).then_some(hash)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::blobs::BlobStorage;
    use crate::types::RecordId;
    use std::sync::Arc;

    fn image(seed: u32, len: u32) -> Vec<u8> {
        let mixed = |i: u32| (i + seed * 1_000_003).wrapping_mul(0x9E37_79B1);
        (0..len).map(|i| ((mixed(i) ^ (mixed(i) >> 15)).wrapping_mul(0x85EB_CA77) >> 24) as u8).collect()
    }

    #[test]
    fn a_blob_is_named_whole_wherever_its_base64_is_stored() {
        let dir = tempfile::TempDir::new().unwrap();
        let log = RecordLog::open(dir.path().join("records.log")).unwrap();
        let blobs = Arc::new(BlobStorage::new(dir.path().join("blobs"), 10).unwrap());
        log.read_blobs_from(Arc::clone(&blobs));
        // With no, one and two signs of padding, and one that is no blob.
        let kept = [image(1, 3_000), image(2, 3_002), image(3, 3_001)];
        let hashes = kept.each_ref().map(|content| blobs.store(content, "image/png").unwrap());
        let texts = kept.each_ref().map(|content| STANDARD.encode(content));
        let other = STANDARD.encode(image(4, 3_000));
        let small = STANDARD.encode(image(5, 300));
        blobs.store(&image(5, 300), "image/png").unwrap();
        let value = format!(r#"["{}","{}","{}","{other}","{small}","{}"]"#, texts[0], texts[1], texts[2], texts[0]).into_bytes();

        let name = |i: usize| PatchStep::Blob { hash: hashes[i], at: 0, len: texts[i].len() as u64 };
        let text = |text: &str| PatchStep::Insert(text.into());
        let last = format!(r#"","{other}","{small}",""#);
        let named = vec![text("[\""), name(0), text("\",\""), name(1), text("\",\""), name(2), text(&last), name(0), text("\"]")];
        let of = |steps: Vec<PatchStep>| name_blobs(&log, b"", &value, steps);
        assert_eq!(of(vec![PatchStep::Insert(value.clone())]), named);

        // The start and the middle of the second, and the end of the third,
        // were found in the value before.
        let second = 2 + texts[0].len() + 3;
        let third = second + texts[1].len() + 3;
        let ends = [second + 100, second + 900, second + 1_000, third + 4_000, third + texts[2].len() + 1, value.len()];
        let mut from = 0;
        let steps = ends.iter().enumerate().map(|(i, &end)| {
            let within = std::mem::replace(&mut from, end)..end;
            match i % 2 {
                0 => PatchStep::Copy(10_000 * i as u64, within.len() as u64),
                _ => PatchStep::Insert(value[within].to_vec()),
            }
        });
        assert_eq!(of(steps.collect()), [
            PatchStep::Copy(0, second as u64),
            name(1),
            text("\",\""),
            name(2),
            PatchStep::Copy(40_000 + texts[2].len() as u64 - 4_000, 1),
            text(&last[1..]),
            name(0),
            text("\"]"),
        ]);

        // A step that inserts nothing of an image leaves it as it is.
        let whole = vec![PatchStep::Copy(7, value.len() as u64)];
        assert_eq!(of(whole.clone()), whole);
        let names = vec![PatchStep::From { record: RecordId(1), item: 0, at: 0, len: value.len() as u64 }];
        assert_eq!(of(names.clone()), names);
    }

    /// The first 3,000 bytes of one, its last, another that begins like it, the
    /// two in one, and the first with more that a record holds.
    #[test]
    fn a_blob_that_is_copied_from_others_is_named_itself() {
        let dir = tempfile::TempDir::new().unwrap();
        let log = RecordLog::open(dir.path().join("records.log")).unwrap();
        let blobs = Arc::new(BlobStorage::new(dir.path().join("blobs"), 10).unwrap());
        log.read_blobs_from(Arc::clone(&blobs));
        let long = image(1, 6_000);
        let other = [&long[..600], &image(2, 3_000)].concat();
        let old = format!(r#"["{}","{}"]"#, STANDARD.encode(&long), STANDARD.encode(&other)).into_bytes();
        let end = old.len() as u64 - 2;
        let second = 2 + 8_000 + 3;
        let more = PatchStep::From { record: RecordId(1), item: 0, at: 0, len: 4_000 };
        let copy = PatchStep::Copy;
        for (content, steps) in [
            (long[..3_000].to_vec(), vec![copy(0, 2 + 4_000), copy(end, 2)]),
            (long[3_000..].to_vec(), vec![copy(0, 2), copy(2 + 4_000, 4_000), copy(end, 2)]),
            (other.clone(), vec![copy(0, 2 + 800), copy(second + 800, 4_000 + 2)]),
            ([&long[..], &other].concat(), vec![copy(0, 2 + 8_000), copy(second, 4_800 + 2)]),
            ([long, image(3, 3_000)].concat(), vec![copy(0, 2 + 8_000), more, copy(end, 2)]),
        ] {
            let text = STANDARD.encode(&content);
            let value = format!(r#"["{text}"]"#).into_bytes();
            assert_eq!(name_blobs(&log, &old, &value, steps.clone()), steps, "it's no blob yet");
            let hash = blobs.store(&content, "image/png").unwrap();
            let name = PatchStep::Blob { hash, at: 0, len: text.len() as u64 };
            let named = [copy(0, 2), name, copy(end, 2)];
            assert_eq!(name_blobs(&log, &old, &value, steps), named);
        }
    }

    /// A store of a blob whose directory can't be synced fails, but leaves the
    /// blob in place, where a power cut may still take it.
    #[test]
    fn a_blob_is_named_only_once_a_power_cut_leaves_it() {
        let dir = tempfile::TempDir::new().unwrap();
        let log = RecordLog::open(dir.path().join("records.log")).unwrap();
        let blobs = Arc::new(BlobStorage::new(dir.path().join("blobs"), 10).unwrap());
        log.read_blobs_from(Arc::clone(&blobs));
        let content = image(1, 3_000);
        let text = STANDARD.encode(&content);
        let stored = vec![PatchStep::Insert(text.clone().into_bytes())];
        let named = || name_blobs(&log, b"", text.as_bytes(), stored.clone());

        blobs.fail_next_sync();
        blobs.store(&content, "image/png").unwrap_err();
        assert!(blobs.exists(&Hash::from_bytes(&content)));
        blobs.fail_next_sync();
        assert_eq!(named(), stored, "its directory still can't be synced");
        // That sync is made up for here, and the one after it has none to make.
        let name = [PatchStep::Blob { hash: Hash::from_bytes(&content), at: 0, len: text.len() as u64 }];
        assert_eq!(named(), name);
        blobs.fail_next_sync();
        assert_eq!(named(), name);
    }
}
