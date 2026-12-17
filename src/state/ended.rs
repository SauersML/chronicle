//! States that have ended.
//!
//! `state.bin` holds the head of every state on every branch and is written
//! whole at each checkpoint, so a state that nobody writes any more goes on
//! costing every checkpoint its bytes, and every open its load. An ending
//! (`Store::end_states`) moves the heads of such states out of `state.bin`
//! and into the log: one [`Ending`] record holds them, and one item of
//! [`ENDED_STATES`], an append log the store keeps for itself, names that
//! record. Both name records by their ids and not by their places in the log,
//! so a tool that copies records to other places can copy these as they are.
//!
//! The states' chains stay as they are, so they read the same now and at
//! every earlier moment. A lookup that finds no head in the index goes on in
//! the list (`StateManager::head`), and the next write to an ended state takes
//! it back into the index first (`StateManager::wake`). The list is a state
//! like any other, so a new branch inherits it, and a branch made at an
//! earlier moment gets the list of that moment.

use super::cache::StateItems;
use super::manager::{StateChainHead, StateSelection};
use crate::error::{Result, StoreError};
use crate::records::RecordLog;
use crate::types::{RecordId, StateStrategy};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// The append log, written by the store alone, that lists the endings.
pub(crate) const ENDED_STATES: &str = "chronicle/ended-states";

pub(crate) const ENDED_STATES_STRATEGY: StateStrategy = StateStrategy::AppendLog {
    delta_snapshot_every: 100,
    full_snapshot_every: 10,
};

/// The namespace a state's id is in: all of it before the last slash. An
/// ending ends one namespace's own states and none of those in a namespace
/// inside it, which may belong to somebody who is still at work.
pub(super) fn namespace_of(state_id: &str) -> Option<&str> {
    state_id.rsplit_once('/').map(|(namespace, _)| namespace)
}

/// The type of the record that holds an ending's heads.
pub(crate) const ENDING_RECORD: &str = "states_ended";

/// A state as the index held it when it ended. In the log its head is an
/// [`EndedHead`].
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct EndedState<Head = StateChainHead> {
    pub id: String,
    pub strategy: Option<StateStrategy>,
    /// `None` for a state that was registered and never written.
    pub head: Option<Head>,
    /// The store's check of the head's item count (`CountCheck::exact`), if
    /// it had one.
    pub counted: Option<bool>,
}

/// A [`StateChainHead`] as the log holds it.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct EndedHead {
    newest: RecordId,
    last_delta_snapshot: Option<RecordId>,
    last_full_snapshot: Option<RecordId>,
    ops_since_delta_snapshot: u64,
    delta_snapshots_since_full: u64,
    has_non_append_since_snapshot: bool,
    item_count: usize,
    item_count_at_last_full: usize,
}

impl EndedHead {
    /// `None` where the id of a record that `head` needs leads to another
    /// record, as the state could not be read by it any more.
    pub fn new(head: StateChainHead, log: &RecordLog) -> Result<Option<Self>> {
        // By name and all of them, so that a new field can't be left out.
        let StateChainHead {
            head_offset,
            ops_since_delta_snapshot,
            delta_snapshots_since_full,
            last_delta_snapshot_offset,
            last_full_snapshot_offset,
            has_non_append_since_snapshot,
            item_count,
            item_count_at_last_full,
        } = head;
        let mut lead_back = true;
        let mut record_at = |place: u64| -> Result<RecordId> {
            let id = log.id_at(place)?;
            lead_back &= log.place_of(id)? == Some(place);
            Ok(id)
        };
        let ended = Self {
            newest: record_at(head_offset)?,
            last_delta_snapshot: last_delta_snapshot_offset.map(&mut record_at).transpose()?,
            last_full_snapshot: last_full_snapshot_offset.map(&mut record_at).transpose()?,
            ops_since_delta_snapshot,
            delta_snapshots_since_full,
            has_non_append_since_snapshot,
            item_count,
            item_count_at_last_full,
        };
        Ok(lead_back.then_some(ended))
    }

    /// The head as the index holds it, with the places `log` has its records in.
    pub fn placed(&self, log: &RecordLog) -> Result<StateChainHead> {
        let place_of = |id: RecordId| -> Result<u64> {
            log.place_of(id)?.ok_or_else(|| {
                StoreError::Corruption(format!("the log has no record {}, which the head of an ended state names", id.0))
            })
        };
        Ok(StateChainHead {
            head_offset: place_of(self.newest)?,
            ops_since_delta_snapshot: self.ops_since_delta_snapshot,
            delta_snapshots_since_full: self.delta_snapshots_since_full,
            last_delta_snapshot_offset: self.last_delta_snapshot.map(place_of).transpose()?,
            last_full_snapshot_offset: self.last_full_snapshot.map(place_of).transpose()?,
            has_non_append_since_snapshot: self.has_non_append_since_snapshot,
            item_count: self.item_count,
            item_count_at_last_full: self.item_count_at_last_full,
        })
    }
}

/// The payload of an ending's record.
#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct Ending<Head = StateChainHead> {
    pub namespace: String,
    /// Ordered by id.
    pub states: Vec<EndedState<Head>>,
}

impl Ending<EndedHead> {
    /// The ending as lookups use it, with the places `log` has its records in.
    pub fn placed(self, log: &RecordLog) -> Result<Ending> {
        let states = self.states.into_iter().map(|EndedState { id, strategy, head, counted }| {
            let head = head.map(|head| head.placed(log)).transpose()?;
            Ok(EndedState { id, strategy, head, counted })
        });
        Ok(Ending { states: states.collect::<Result<_>>()?, namespace: self.namespace })
    }
}

impl Ending {
    pub fn get(&self, state_id: &str) -> Option<&EndedState> {
        let at = self.states.binary_search_by(|state| state.id.as_str().cmp(state_id)).ok()?;
        Some(&self.states[at])
    }
}

/// An item of [`ENDED_STATES`].
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct EndingItem {
    pub namespace: String,
    /// The sequence of the write that put this item on the list.
    pub sequence: u64,
    /// The ending's record.
    pub record: RecordId,
}

impl EndingItem {
    pub fn decode(item: &[u8]) -> Result<Self> {
        serde_json::from_slice(item)
            .map_err(|error| StoreError::Corruption(format!("an item of '{ENDED_STATES}' doesn't decode: {error}")))
    }
}

/// [`ENDED_STATES`] as lookups use it. Every list of endings it returns is
/// ordered from the newest ending to the oldest: a state that was written
/// again and ended again is as its newest ending says.
#[derive(Clone, Debug, Default)]
pub(super) struct EndingList {
    items: Vec<EndingItem>,
    /// Each namespace's endings, oldest first.
    by_namespace: HashMap<String, Vec<RecordId>>,
}

impl EndingList {
    pub fn from_items(items: &StateItems) -> Result<Self> {
        let mut list = Self::default();
        for index in 0..items.len() {
            let item = items.get(index)?.unwrap_or_default();
            list.push(EndingItem::decode(&item)?);
        }
        Ok(list)
    }

    pub fn push(&mut self, item: EndingItem) {
        self.by_namespace.entry(item.namespace.clone()).or_default().push(item.record);
        self.items.push(item);
    }

    /// The endings that may hold `state_id`.
    pub fn naming(&self, state_id: &str) -> Vec<RecordId> {
        let endings = namespace_of(state_id).and_then(|namespace| self.by_namespace.get(namespace));
        endings.into_iter().flatten().rev().copied().collect()
    }

    /// The endings that may hold a state of `selection`.
    pub fn touching(&self, selection: &StateSelection) -> Vec<RecordId> {
        let touches = |item: &&EndingItem| {
            let within = format!("{}/", item.namespace);
            selection.state_ids.iter().any(|id| id.starts_with(&within))
                || selection
                    .state_prefixes
                    .iter()
                    .any(|prefix| prefix.starts_with(&within) || within.starts_with(prefix))
        };
        self.items.iter().rev().filter(touches).map(|item| item.record).collect()
    }

    /// The endings listed after `sequence`.
    pub fn after(&self, sequence: u64) -> Vec<RecordId> {
        self.items.iter().rev().filter(|item| item.sequence > sequence).map(|item| item.record).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{BranchId, RecordInput, Sequence};
    use tempfile::TempDir;

    #[test]
    fn a_head_is_recorded_only_where_every_id_leads_back_to_its_record() {
        let dir = TempDir::new().unwrap();
        let log = RecordLog::open(dir.path().join("records.log")).unwrap();
        let records: Vec<(RecordId, u64)> = (1..=4)
            .map(|n| {
                let input = RecordInput::raw("update", vec![n as u8; 10 * n as usize]);
                let (record, place) = log.append(input, BranchId(1), Sequence(n)).unwrap();
                (record.id, place)
            })
            .collect();
        // The second record's id leads to the last one, as if both had it.
        let doubled = (records[1].0, records[3].1);
        let places: HashMap<RecordId, u64> = records.iter().copied().chain([doubled]).collect();
        log.find_with(move |id| Ok(places.get(&id).copied()));

        let head = |newest: usize, delta: Option<usize>, full: Option<usize>| StateChainHead {
            head_offset: records[newest].1,
            ops_since_delta_snapshot: 3,
            delta_snapshots_since_full: 5,
            last_delta_snapshot_offset: delta.map(|n| records[n].1),
            last_full_snapshot_offset: full.map(|n| records[n].1),
            has_non_append_since_snapshot: true,
            item_count: 7,
            item_count_at_last_full: 6,
        };
        for whole in [head(2, None, None), head(2, Some(2), Some(0))] {
            let text = serde_json::to_vec(&EndedHead::new(whole.clone(), &log).unwrap().unwrap()).unwrap();
            let read: EndedHead = serde_json::from_slice(&text).unwrap();
            assert_eq!(format!("{:?}", read.placed(&log).unwrap()), format!("{whole:?}"));
        }
        for doubled in [head(1, None, None), head(2, Some(1), Some(0)), head(2, None, Some(1))] {
            assert!(EndedHead::new(doubled, &log).unwrap().is_none());
        }
    }
}
