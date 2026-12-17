//! A whole value stored as its difference from the value before it.
//!
//! A patch's steps name bytes of the value at the record before it in the
//! chain, which is a whole value or a patch itself. A read goes back to the
//! whole value and puts the patches above it together into one, in pairs, so
//! the value is copied once however many there are.

use crate::error::{Result, StoreError};
use crate::types::{Patch, PatchStep, StateOperation};

/// When a value is stored whole again.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// Once the patches since the last whole value take this many times the
    /// bytes of the value.
    pub times: u64,
    /// Once there are this many of them.
    pub patches: u32,
}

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

impl Patch {
    /// The patch from `old` to `new`, after `before` if the record of `old` is
    /// a patch itself. `None` where `new` is better stored whole.
    pub(crate) fn between(old: &[u8], new: &[u8], before: Option<&Patch>, limits: Limits) -> Option<Patch> {
        let (sum, patches) = before.map_or((0, 0), |patch| (patch.patch_sum, patch.patches));
        let most = (limits.times * new.len() as u64).checked_sub(sum)?;
        if patches >= limits.patches {
            return None;
        }
        let steps = steps(old, new, most.min(new.len() as u64).checked_sub(RECORD)?)?;
        let patch = Patch {
            len: new.len() as u64,
            crc32: crc32fast::hash(new),
            patch_sum: sum + RECORD + steps.iter().map(size).sum::<u64>(),
            patches: patches + 1,
            item_count: super::manager::replaced_item_count(new),
            steps,
        };
        // A fault in the differ costs a larger record and never a value.
        apply(old, std::slice::from_ref(&patch)).is_ok_and(|value| value == new).then_some(patch)
    }
}

/// The value that `patches`, oldest first, make of `whole`.
pub(crate) fn apply(whole: &[u8], patches: &[Patch]) -> Result<Vec<u8>> {
    let Some(newest) = patches.last() else { return Ok(whole.to_vec()) };
    let mut inserted = Vec::new();
    let mut parts: Vec<Vec<Run>> = patches.iter().map(|patch| runs(patch, &mut inserted)).collect();
    while parts.len() > 1 {
        parts = parts
            .chunks(2)
            .map(|pair| match pair {
                [earlier, later] => compose(earlier, later),
                _ => Ok(pair[0].clone()),
            })
            .collect::<Result<_>>()?;
    }
    let mut value = Vec::new();
    for run in &parts[0] {
        let (bytes, from) = match run.from & INSERTED {
            0 => (whole, run.from),
            _ => (&inserted[..], run.from & !INSERTED),
        };
        let end = from.checked_add(run.len).ok_or_else(malformed)?;
        value.extend_from_slice(bytes.get(from as usize..end as usize).ok_or_else(malformed)?);
    }
    if value.len() as u64 != newest.len || crc32fast::hash(&value) != newest.crc32 {
        return Err(StoreError::Corruption(
            "a value put together from patches doesn't match its checksum: the last whole value or a patch above it is damaged".into(),
        ));
    }
    Ok(value)
}

/// `operations`, oldest first, with a whole value and the patches after it as
/// one `Set` of the value they give.
pub(crate) fn resolve(operations: Vec<StateOperation>) -> Result<Vec<StateOperation>> {
    let Some(last) = operations.iter().rposition(|op| matches!(op, StateOperation::Patch(_))) else {
        return Ok(operations);
    };
    let mut operations = operations.into_iter();
    let whole = match operations.next() {
        Some(StateOperation::Set(value) | StateOperation::Snapshot(value)) => value,
        _ => return Err(malformed()),
    };
    let patches = operations
        .by_ref()
        .take(last)
        .map(|op| match op {
            StateOperation::Patch(patch) => Ok(patch),
            _ => Err(malformed()),
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(std::iter::once(StateOperation::Set(apply(&whole, &patches)?)).chain(operations).collect())
}

fn malformed() -> StoreError {
    StoreError::Corruption("a patch doesn't fit the value before it".into())
}

fn size(step: &PatchStep) -> u64 {
    match step {
        PatchStep::Copy(..) => 17,
        PatchStep::Insert(bytes) => 12 + bytes.len() as u64,
    }
}

fn runs(patch: &Patch, inserted: &mut Vec<u8>) -> Vec<Run> {
    patch
        .steps
        .iter()
        .map(|step| match step {
            PatchStep::Copy(from, len) => Run { from: *from & !INSERTED, len: *len },
            PatchStep::Insert(bytes) => {
                let from = INSERTED | inserted.len() as u64;
                inserted.extend_from_slice(bytes);
                Run { from, len: bytes.len() as u64 }
            }
        })
        .collect()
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

/// Steps from `old` to `new` of at most `most` bytes.
fn steps(old: &[u8], new: &[u8], most: u64) -> Option<Vec<PatchStep>> {
    let start = same_start(old, new);
    let end = same_end(&old[start..], &new[start..]);
    let mut out = Steps { steps: Vec::new(), size: 0 };
    out.copy(0, start);
    middle(old, start..old.len() - end, &new[start..new.len() - end], most, &mut out)?;
    out.copy(old.len() - end, end);
    (out.size <= most).then_some(out.steps)
}

/// Steps to `new` from the blocks of `old[within]`.
fn middle(old: &[u8], within: std::ops::Range<usize>, new: &[u8], most: u64, out: &mut Steps) -> Option<()> {
    let first = within.start;
    let old = &old[within];
    let block = (old.len() / MAX_BLOCKS).max(BLOCK);
    if old.len() < block || new.len() < block {
        out.insert(new);
        return Some(());
    }

    // Which block of `old`, plus one, by the block's hash. A wrong or a lost
    // entry only makes the patch larger.
    let bits = (old.len() / block * 2).next_power_of_two().trailing_zeros();
    let slot = |hash: u32| (hash.wrapping_mul(0x9E37_79B1) >> (32 - bits)) as usize;
    let mut blocks = vec![0u32; 1 << bits];
    for (i, bytes) in old.chunks_exact(block).enumerate() {
        blocks[slot(hash(bytes))] = i as u32 + 1;
    }

    let leaving = PRIME.wrapping_pow(block as u32);
    let mut rolling = hash(&new[..block]);
    // `new[..done]` is in `out`, and `after` is where the last copy ended.
    let (mut at, mut done, mut after) = (0, 0, 0);
    while at + block <= new.len() {
        let here = &new[at..at + block];
        // As far on in `old` as in `new` since the last copy, then the block
        // with this hash.
        let onward = after + (at - done);
        let found = [Some(onward), blocks[slot(rolling)].checked_sub(1).map(|i| i as usize * block)]
            .into_iter()
            .flatten()
            .find(|&from| old.get(from..from + block) == Some(here));
        if let Some(from) = found {
            let back = same_end(&old[..from], &new[done..at]);
            let ahead = same_start(&old[from + block..], &new[at + block..]);
            out.insert(&new[done..at - back]);
            out.copy(first + from - back, back + block + ahead);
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

struct Steps {
    steps: Vec<PatchStep>,
    size: u64,
}

impl Steps {
    fn copy(&mut self, from: usize, len: usize) {
        match self.steps.last_mut() {
            _ if len == 0 => {}
            Some(PatchStep::Copy(last, n)) if *last + *n == from as u64 => *n += len as u64,
            _ => self.push(PatchStep::Copy(from as u64, len as u64)),
        }
    }

    fn insert(&mut self, bytes: &[u8]) {
        match self.steps.last_mut() {
            _ if bytes.is_empty() => {}
            Some(PatchStep::Insert(last)) => {
                last.extend_from_slice(bytes);
                self.size += bytes.len() as u64;
            }
            _ => self.push(PatchStep::Insert(bytes.to_vec())),
        }
    }

    fn push(&mut self, step: PatchStep) {
        self.size += size(&step);
        self.steps.push(step);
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
            From(u64, u64, u64),
        }
        let step = rmp_serde::to_vec(&Later::From(7, 0, 9)).unwrap();
        let error = rmp_serde::from_slice::<PatchStep>(&step).unwrap_err().to_string();
        assert!(error.contains("From") && error.contains("Copy"), "{error}");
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
        assert!(resolve(vec![StateOperation::Patch(patch)]).is_err(), "no whole value before it");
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
                let steps = steps(&old, &value, u64::MAX).unwrap();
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
