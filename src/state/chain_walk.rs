use super::patch::{self, Texts};
use crate::error::Result;
use crate::records::RecordLog;
use crate::types::{Record, RecordId, Sequence, StateOperation, StateUpdateRecord};
use std::sync::Arc;

/// How a record bears on the ones before it in its chain.
pub(crate) enum Reach {
    /// It holds the whole value, so the walk ends with it.
    Whole,
    /// It holds every change since the snapshot before it, so the walk goes
    /// on to that snapshot.
    SinceSnapshot,
    /// It makes a whole value from the one before it, so the walk goes on to
    /// that one, whatever covers it.
    Patch,
    /// It changes the value before it.
    Change,
}

/// What a walk reads from a record.
pub(crate) struct Step<T> {
    /// The offset of the record before it in the chain.
    pub(crate) prev: Option<u64>,
    pub(crate) reach: Reach,
    pub(crate) value: T,
}

/// What it takes to rebuild a state at `head_offset`, newest first.
///
/// `decode` reads each record, given its offset and whether a newer snapshot
/// covers it, in which case a `Change` is left out.
pub(crate) struct ChainWalk<'a, F = ()> {
    log: &'a RecordLog,
    next: Option<u64>,
    at: Option<Sequence>,
    first: Option<(u64, RecordId)>,
    covered: bool,
    decode: F,
}

impl<'a> ChainWalk<'a> {
    /// A walk that gives each operation, a `List` as the one it stands for. A
    /// `Patch` still names what it names: `operations` reads that.
    pub(crate) fn new(
        log: &'a Arc<RecordLog>,
        head_offset: u64,
        at: Option<Sequence>,
    ) -> ChainWalk<'a, impl FnMut(&Record, u64, bool) -> Result<Step<StateOperation>> + 'a> {
        ChainWalk::decoding(log, head_offset, at, move |record, offset, _| {
            let update = StateUpdateRecord::decode(record)?;
            // One newer than the walk is for isn't wanted, only what is before it.
            let operation = match update.operation {
                newer if at.is_some_and(|at| record.sequence > at) => newer,
                StateOperation::Patch(patch) => {
                    patch::check(&patch, record.id)?;
                    StateOperation::Patch(patch)
                }
                operation => super::with_text(log, record, offset, operation)?,
            };
            let reach = match &operation {
                StateOperation::Snapshot(_) | StateOperation::Set(_) => Reach::Whole,
                StateOperation::DeltaSnapshot(_) | StateOperation::TreeDeltaSnapshot(_) => {
                    Reach::SinceSnapshot
                }
                StateOperation::Patch(patch) if patch::copies(&patch.steps) => Reach::Patch,
                StateOperation::Patch(_) => Reach::Whole,
                _ => Reach::Change,
            };
            Ok(Step { prev: update.prev_update_offset, reach, value: operation })
        })
    }
}

impl<'a, F> ChainWalk<'a, F> {
    pub(crate) fn decoding<T>(
        log: &'a RecordLog,
        head_offset: u64,
        at: Option<Sequence>,
        decode: F,
    ) -> Self
    where
        F: FnMut(&Record, u64, bool) -> Result<Step<T>>,
    {
        Self { log, next: Some(head_offset), at, first: None, covered: false, decode }
    }

    pub(crate) fn first_offset(&self) -> Option<u64> {
        self.first.map(|(offset, _)| offset)
    }
}

impl<F: FnMut(&Record, u64, bool) -> Result<Step<StateOperation>>> ChainWalk<'_, F> {
    /// All of them, oldest first, with a whole value and the patches after it
    /// as one `Set` of the value they give.
    pub(crate) fn operations(&mut self) -> Result<Vec<StateOperation>> {
        let mut operations = self.by_ref().collect::<Result<Vec<_>>>()?;
        operations.reverse();
        let Some((_, own)) = self.first else { return Ok(operations) };
        let mut texts = Texts::new(self.log, own);
        patch::resolve(operations, |step| texts.read(step))
    }
}

impl<T, F: FnMut(&Record, u64, bool) -> Result<Step<T>>> Iterator for ChainWalk<'_, F> {
    type Item = Result<T>;

    fn next(&mut self) -> Option<Self::Item> {
        while let Some(offset) = self.next.take() {
            let read = self
                .log
                .read_at(offset)
                .and_then(|record| Ok((record.sequence, record.id, (self.decode)(&record, offset, self.covered)?)));
            let (sequence, id, step) = match read {
                Ok(read) => read,
                Err(e) => return Some(Err(e)),
            };
            self.next = step.prev;
            if self.at.is_some_and(|at| sequence > at) {
                continue;
            }
            self.first.get_or_insert((offset, id));
            match step.reach {
                Reach::Whole => self.next = None,
                Reach::SinceSnapshot => self.covered = true,
                Reach::Change if self.covered => continue,
                Reach::Patch | Reach::Change => {}
            }
            return Some(Ok(step.value));
        }
        None
    }
}
