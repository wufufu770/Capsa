# Concurrency tests

Phase 0 checks the `flock` workspace lock, including a symlink that resolves to the same device and inode, and the in-process single-writer queue.

Slot admission, snapshot coordination, and cross-process queueing belong to later phases.
