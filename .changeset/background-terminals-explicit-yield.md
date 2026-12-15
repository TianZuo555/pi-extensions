---
"@tian.zuo/pi-background-terminals": minor
---

Code Mode now waits up to 60 seconds by default. If the command is still running, the call rejects with the terminal ID. Set `yield_time_ms` to receive a structured `running` result instead. The command continues until it exits, reaches its own timeout or is stopped.

Prevent duplicate starts in the queue and duplicate output from overlapping waits. Bound combined script output to 1 MiB and report observed edits in `changed_files`. Show queue time, last output and remaining runtime in `/ps`.
