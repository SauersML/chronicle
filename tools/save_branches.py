"""Two variants of #99 for the measurement. "branches": branches.bin is saved at every sync, only the state files wait. "keep": the same,
and after its index branches.bin names the newest state change since state.bin was saved, so an open can refuse as today if it is gone."""
import sys

def change(path, *pairs):
    text = open(path).read()
    for old, new, times in pairs:
        assert text.count(old) == times, (path, text.count(old), old)
        text = text.replace(old, new)
    open(path, "w").write(text)

change("src/store.rs", (
    "        } else {\n            self.log.sync()?;\n        }\n        let in_sync",
    "        } else {\n            self.log.sync()?;\n            self.branches.save()?;\n        }\n        let in_sync", 1))
if sys.argv[1] == "keep":
    change("src/branches/manager.rs",
        ("    checkpoint: Checkpoint,\n", """    checkpoint: Checkpoint,

    /// The newest state change that `state.bin` doesn't hold yet. The file names it after the index, where older releases don't look.
    pub(crate) newest_update: RwLock<Option<(BranchId, Sequence)>>,
""", 1),
        ("            checkpoint: Checkpoint::default(),\n",
         "            checkpoint: Checkpoint::default(),\n            newest_update: RwLock::new(None),\n", 2),
        ("        self.checkpoint.save(\n            &self.path,\n", """        let newest = self.newest_update.read().map(|(branch, sequence)| [branch.0, sequence.0].map(u64::to_le_bytes).concat());
        self.checkpoint.save(
            &self.path,
""", 1),
        ("                &encoded,\n            ],\n", "                &encoded,\n                &newest.unwrap_or_default(),\n            ],\n", 1),
        ("        file.read_exact(&mut encoded)?;\n", """        file.read_exact(&mut encoded)?;
        let mut rest = Vec::new();
        file.read_to_end(&mut rest)?;
        if let Ok(newest) = <[u8; 16]>::try_from(rest) {
            let newest = u128::from_le_bytes(newest);
            *self.newest_update.write() = Some((BranchId(newest as u64), Sequence((newest >> 64) as u64)));
        }
""", 1))
    change("src/store.rs",
        ("        write.unsaved_updates = write.unsaved_updates.saturating_add(1);\n",
         """        write.unsaved_updates = write.unsaved_updates.saturating_add(1);
        *self.branches.newest_update.write() = Some((branch.id, record.sequence));
""", 1),
        ("        self.branches.save_selecting(current)?;\n",
         "        *self.branches.newest_update.write() = None;\n        self.branches.save_selecting(current)?;\n", 1),
        ("        let heads = state.validate_offsets(log_end);\n",
         """        let heads = state.validate_offsets(log_end);
        let lost_update = branches.newest_update.read().is_some_and(|(branch, sequence)| newest.get(&branch).copied() < Some(sequence));
""", 1),
        ("        if heads.is_err() {\n            return Err(StoreError::Corruption(format!(\n                \"{missing}. This open",
         "        if heads.is_err() || lost_update {\n            return Err(StoreError::Corruption(format!(\n                \"{missing}. This open", 1))
print("variant:", sys.argv[1])
