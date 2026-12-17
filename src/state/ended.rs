//! States that have ended.
//!
//! `state.bin` holds the head of every state on every branch and is written
//! whole at each checkpoint, so a state that nobody writes any more goes on
//! costing every checkpoint its bytes, and every open its load. An ending
//! (`Store::end_states`) moves the heads of such states out of `state.bin`
//! and into the log: one [`Ending`] record holds them, and one item of
//! [`ENDED_STATES`], an append log the store keeps for itself, says where
//! that record is.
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
use crate::types::StateStrategy;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// The append log, written by the store alone, that lists the endings.
pub(crate) const ENDED_STATES: &str = "chronicle/ended-states";

pub(crate) const ENDED_STATES_STRATEGY: StateStrategy = StateStrategy::AppendLog {
    delta_snapshot_every: 100,
    full_snapshot_every: 10,
};

/// The type of the record that holds an ending's heads.
pub(crate) const ENDING_RECORD: &str = "states_ended";

/// A state as the index held it when it ended.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct EndedState {
    pub id: String,
    pub strategy: Option<StateStrategy>,
    /// `None` for a state that was registered and never written.
    pub head: Option<StateChainHead>,
    /// The store's check of the head's item count (`CountCheck::exact`), if
    /// it had one.
    pub counted: Option<bool>,
}

/// The payload of an ending's record.
#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct Ending {
    pub prefix: String,
    /// Ordered by id.
    pub states: Vec<EndedState>,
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
    pub prefix: String,
    /// The sequence of the write that put this item on the list.
    pub sequence: u64,
    /// Where the log holds the ending's record.
    pub offset: u64,
}

impl EndingItem {
    pub fn decode(item: &[u8]) -> Result<Self> {
        serde_json::from_slice(item)
            .map_err(|error| StoreError::Corruption(format!("an item of '{ENDED_STATES}' doesn't decode: {error}")))
    }
}

/// [`ENDED_STATES`] as lookups use it. Every list of offsets it returns is
/// ordered from the newest ending to the oldest: a state that was written
/// again and ended again is as its newest ending says.
#[derive(Debug, Default)]
pub(super) struct EndingList {
    items: Vec<EndingItem>,
    by_prefix: HashMap<String, Vec<usize>>,
}

impl EndingList {
    pub fn from_items(items: &StateItems) -> Result<Self> {
        let mut list = Self::default();
        for (at, item) in items.iter().enumerate() {
            let item = EndingItem::decode(item)?;
            list.by_prefix.entry(item.prefix.clone()).or_default().push(at);
            list.items.push(item);
        }
        Ok(list)
    }

    /// The endings that may hold `state_id`.
    pub fn naming(&self, state_id: &str) -> Vec<u64> {
        let ends = state_id.char_indices().map(|(at, c)| at + c.len_utf8());
        let mut found: Vec<usize> = ends
            .filter_map(|end| self.by_prefix.get(&state_id[..end]))
            .flatten()
            .copied()
            .collect();
        found.sort_unstable_by(|a, b| b.cmp(a));
        found.into_iter().map(|at| self.items[at].offset).collect()
    }

    /// The endings that may hold a state of `selection`.
    pub fn touching(&self, selection: &StateSelection) -> Vec<u64> {
        let touches = |item: &&EndingItem| {
            selection.state_ids.iter().any(|id| id.starts_with(&item.prefix))
                || selection
                    .state_prefixes
                    .iter()
                    .any(|prefix| prefix.starts_with(&item.prefix) || item.prefix.starts_with(prefix))
        };
        self.items.iter().rev().filter(touches).map(|item| item.offset).collect()
    }

    /// The endings listed after `sequence`.
    pub fn after(&self, sequence: u64) -> Vec<u64> {
        self.items.iter().rev().filter(|item| item.sequence > sequence).map(|item| item.offset).collect()
    }
}
