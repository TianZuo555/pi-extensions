---
"@tian.zuo/pi-rex": minor
---

Copy missing ignored and untracked `.pi`, `.env*`, and configured extra local files (`rex.worktreeSyncPaths`) from the main git worktree into a linked worktree on `session_start` inside Rex. Existing files are never overwritten, git-tracked files deleted on the worktree branch are never resurrected, and `rex.worktreeSync: false` disables the sync.
