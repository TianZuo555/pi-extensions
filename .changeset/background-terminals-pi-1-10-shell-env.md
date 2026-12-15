---
"@tian.zuo/pi-background-terminals": patch
---

Support Pi 1.10 Git Bash on Windows. Pi 1.10's `getShellConfig()` returns `commandTransport: "env"` for Git Bash, MSYS2, and Cygwin, and fails a command that is appended to `args`. The bash override now passes the command in `SHELL_COMMAND_ENV_VAR`, as Pi's built-in bash tool does.
