//! Loads the part of the log that a walk from newer records to older ones
//! comes to next.
//!
//! A state is rebuilt from its newest change back to its last whole value.
//! The system reads ahead of reads that go forward, so after a start with
//! nothing of the log in memory each change of such a walk waits for the disk
//! by itself.

use std::fs::File;
use std::ops::Range;

/// The longest step back between two records that still counts as near: about
/// what a disk reads in order in the time one read by itself takes.
const NEAR: u64 = 300_000;

/// The first piece a walk loads. Each later one is twice as long, up to
/// [`LARGEST_PIECE`].
const FIRST_PIECE: u64 = 256 * 1024;
const LARGEST_PIECE: u64 = 8 * 1024 * 1024;

/// The reads of a log so far, as far as they say what comes next.
#[derive(Default)]
pub(super) struct BackwardWalk {
    last: u64,
    near_steps: u32,
    /// Everything from here up to where the walk began to load is asked for.
    loaded_from: u64,
    piece: u64,
}

impl BackwardWalk {
    /// What to load now that the record at `offset` is read: a piece that ends
    /// where the last one began, from the second near step back on, and again
    /// each time the walk is halfway through what is loaded.
    pub(super) fn step(&mut self, offset: u64) -> Option<Range<u64>> {
        let gap = self.last.checked_sub(offset);
        self.last = offset;
        if !gap.is_some_and(|gap| gap > 0 && gap <= NEAR) {
            self.near_steps = 0;
            return None;
        }
        self.near_steps = self.near_steps.saturating_add(1);
        match self.near_steps {
            1 => return None,
            2 => (self.loaded_from, self.piece) = (offset, FIRST_PIECE),
            _ if offset > self.loaded_from + self.piece / 4 => return None,
            _ => {}
        }
        let end = self.loaded_from.min(offset);
        self.loaded_from = end.saturating_sub(self.piece);
        self.piece = (self.piece * 2).min(LARGEST_PIECE);
        (end > self.loaded_from).then_some(self.loaded_from..end)
    }
}

/// Ask the system to load `part` of `file` into its cache, without waiting for
/// it. Only a hint: where it fails or isn't there, the reads that follow go to
/// the disk themselves.
pub(super) fn load(file: &File, part: Range<u64>) {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        use std::os::fd::AsRawFd;
        // Linux cuts one request down to the device's read-ahead size.
        const REQUEST: u64 = 128 * 1024;
        let mut at = part.start;
        while at < part.end {
            let len = REQUEST.min(part.end - at);
            unsafe { libc::posix_fadvise(file.as_raw_fd(), at as libc::off_t, len as libc::off_t, libc::POSIX_FADV_WILLNEED) };
            at += len;
        }
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::fd::AsRawFd;
        let advice = libc::radvisory {
            ra_offset: part.start as libc::off_t,
            ra_count: (part.end - part.start) as libc::c_int,
        };
        unsafe { libc::fcntl(file.as_raw_fd(), libc::F_RDADVISE, &advice) };
    }
    #[cfg(not(any(target_os = "linux", target_os = "android", target_os = "macos")))]
    let _ = (file, part);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parts(offsets: impl IntoIterator<Item = u64>) -> Vec<Range<u64>> {
        let mut walk = BackwardWalk::default();
        offsets.into_iter().filter_map(|offset| walk.step(offset)).collect()
    }

    #[test]
    fn a_walk_back_in_near_steps_loads_everything_before_it_reads_it() {
        let start = 100_000_000;
        let mut walk = BackwardWalk::default();
        let mut loaded = start..start;
        for offset in (0..=start).rev().step_by(4_000) {
            if start - offset > 8_000 {
                assert!(loaded.start <= offset, "{offset} is read before it is loaded");
            }
            if let Some(part) = walk.step(offset) {
                assert!(part.end <= loaded.start && part.end - part.start <= LARGEST_PIECE);
                loaded.start = part.start;
            }
        }
        assert_eq!(loaded.start, 0);
    }

    #[test]
    fn far_steps_steps_forward_and_repeated_reads_load_nothing() {
        assert_eq!(parts((0..100).map(|i| 1_000_000_000 - i * (NEAR + 1))), []);
        assert_eq!(parts((0..100).map(|i| i * 4_000)), []);
        assert_eq!(parts([50_000; 100]), []);
        assert_eq!(parts([90_000, 80_000, 500_000, 490_000, 2_000_000]), []);
    }
}
