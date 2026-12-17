//! State management with per-state chains.
//!
//! State updates form independent chains per state ID, allowing O(k)
//! reconstruction where k = updates since last snapshot, regardless
//! of total events in the store.

mod cache;
mod chain_walk;
mod ended;
mod field_index;
mod manager;
mod operations;
mod tracked;

pub use cache::StateItems;
pub use field_index::{FieldIndexKind, FieldIndexManager};
pub use manager::{
    BranchHeads, ChainStats, CompactionStats, SnapshotNeeded, StateChainHead, StateIndex,
    StateManager, StateSelection,
};
pub(crate) use chain_walk::ChainWalk;
pub(crate) use ended::{EndingItem, ENDED_STATES, ENDED_STATES_STRATEGY, ENDING_RECORD};
pub(crate) use manager::{is_non_append_change, ItemCount};
pub use operations::{apply_operation, materialize_operations};
pub(crate) use operations::{
    array_len_after, array_len_from, materialize_operations_tagged, snapshot_item_count,
};
