//! State management with per-state chains.
//!
//! State updates form independent chains per state ID, allowing O(k)
//! reconstruction where k = updates since last snapshot, regardless
//! of total events in the store.

mod cache;
mod blob_text;
mod chain_walk;
mod ended;
mod field_index;
mod logged_items;
mod logged_text;
mod manager;
mod operations;
mod journal;
pub(crate) mod patch;
mod places;
mod tracked;

pub use cache::StateItems;
pub use field_index::FieldIndexKind;
pub use manager::{
    BranchHeads, ChainStats, CompactionStats, SnapshotNeeded, StateChainHead, StateIndex,
    StateManager, StateSelection,
};
pub(crate) use chain_walk::ChainWalk;
pub(crate) use ended::{EndingItem, ENDED_STATES, ENDED_STATES_STRATEGY, ENDING_RECORD};
#[cfg(test)]
pub(crate) use journal::JOURNAL_FSYNC_FAILURES;
pub(crate) use journal::{Extent, Mark};
pub(crate) use places::{list_copy, snapshot as list_snapshot, tables_of, with_text};
pub(crate) use manager::{is_non_append_change, ItemCount};
pub use operations::{apply_operation, materialize_operations};
pub(crate) use operations::{
    array_len_after, array_len_from, materialize_operations_tagged, snapshot_item_count,
};
