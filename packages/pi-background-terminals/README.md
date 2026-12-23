# @tian.zuo/pi-background-terminals

Release notes: [changelog](https://github.com/TianZuo555/pi-extensions/blob/main/packages/pi-background-terminals/CHANGELOG.md) · [GitHub releases](https://github.com/TianZuo555/pi-extensions/releases)

This extension replaces the built-in `bash` tool of Pi. Long commands move to
the background. The model can continue its work while these commands run.

```text
■ 2 background terminals running • /ps to view
```

## Overview

- Each command starts in a new shell. The tool waits a short time for the
  command to stop.
- If the command stops in that time, the tool returns the output.
- If the command continues after that time, the tool returns a terminal ID.
  The command continues in the background.
- When a background command stops, the extension sends the result to the model
  one time only.
- The `/ps` command shows all terminals and their full output.

The model has three tools:

| Tool | Function |
| --- | --- |
| `bash` | Runs a command. Moves a long command to the background. |
| `terminal_wait` | Waits until a background terminal stops. Returns the result. |
| `terminal_stop` | Stops a background terminal and all of its child processes. |

## The `bash` tool

Pi lets an extension replace a built-in tool that has the same name. This
extension registers `bash`. The model does not have to select between two
shell tools. At startup, Pi can show a warning about the replaced tool. This
warning is expected.

### Parameters

| Parameter | Description |
| --- | --- |
| `command` | The Bash script to run. This parameter is necessary. |
| `timeout` | The maximum run time in seconds. At this time, the extension stops the full process tree. There is no default limit. |
| `working_dir` | The directory for the command. The default is the session directory. A `cd` command alone has no effect on later calls. |
| `title` | A short label for `/ps`. The default label comes from the command, without a `D=/path;` or `cd /path &&` prefix. |
| `yield_time_ms` | The initial wait in milliseconds. The default is 10,000 ms. A value below 250 ms or above 300,000 ms changes to the nearest limit. Code Mode waits up to 60 seconds by default. Set this value to receive a running result instead of an error at the deadline. |

### Sequence for each call

1. The extension finds Bash with the usual Pi procedure. It keeps the Pi
   settings `shellPath` and `shellCommandPrefix`.
2. The extension adds `<agent-dir>/bin` to `PATH` if it is not there. It sets
   `PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL`, and
   `PI_REASONING_LEVEL`, as the built-in tool does.
3. The extension starts the command in a new shell. The command has no
   interactive input. The extension records stdout and stderr separately.
4. If the command stops during the initial wait, the tool returns the exit
   status and the output. For a large output, the tool shows only the start
   and the end. A non-zero exit or a timeout is a tool error.
5. If the command continues after the initial wait, the tool returns a
   terminal ID, for example `bt-a12b34c56d78ef90-1`.

### Results of background commands

When a background command stops, the extension sends the result to the model.
During an agent run, the model receives the result after its current tool batch.
This lets the model continue its work. When the agent is idle, the result waits
for the next turn instead of starting a new run.

If you interrupt the agent with Esc, background commands keep running. Their
results wait for your next user prompt, which includes all unread results in the
first model request and restores normal delivery. A custom message from another
extension does not end this pause. This also applies when `/compact` interrupts
an active run.

During an agent run, the extension keeps each result until the current turn
ends. Thus a `terminal_wait` call in that turn returns the result itself.

The extension sends each result one time only. If commands stop at almost the
same time, the extension sends one message for all of them:

- It waits until no new result comes for 1,000 ms.
- It does not wait more than 3,000 ms in total.
- One message contains a maximum of 32 KiB.
- During an agent run, one message contains all the results of the turn.

If the model ends its run while a result waits, the extension sends that
result immediately. The model then continues in the same run.

### Limits

- A maximum of 8 commands can run at the same time. This limit includes
  foreground commands and background terminals.
- If 8 commands run, a new call waits for a free slot. The calls start in the
  sequence that they arrive. If no slot becomes free in 10 seconds, the call
  fails.
- `/ps` shows the last 32 terminals.
- The maximum `timeout` is approximately 2,147,483 seconds. This is the limit
  of a Node.js timer.

### Cancellation

- If you cancel a call before the command starts, the command does not start.
  This rule also applies to a call that waits for a free slot, and to the
  fallback.
- If you press Esc after the command starts, the initial wait stops. The
  command continues in the background. If Esc interrupts the agent, the
  result waits for your next prompt.

### Fallback to the built-in tool

The extension uses the standard foreground `bash` tool of Pi in two
conditions:

- The managed runtime cannot start.
- A start error shows that no child process exists.

The result then contains a warning. The warning tells that the background
function and `/ps` are not available for this call.

The extension does not use the fallback after a command starts. It also does
not use the fallback after an exit error, a timeout, or a cancellation. A
second run of a command can cause its side effects two times.

## The `terminal_wait` tool

Use this tool when the model has no other work to do. Do not use `sleep` for
this purpose.

| Parameter | Description |
| --- | --- |
| `ids` | The terminal IDs. The default is all background terminals that run. |
| `timeout` | The maximum wait in seconds. The default is 300 s. A value below 1 s or above 3,600 s changes to the nearest limit. |

- The tool returns when one of the terminals stops.
- If a result waits for delivery, the tool returns that result immediately.
  The `running` field still names the other background terminals that run,
  because the default target is all of them.
- Only one caller receives the result. Other calls waiting for the same
  terminal get its ID in `alreadyReported`. No later message repeats it.
- The timeout or Esc stops the wait. They do not stop a terminal. A terminal
  that stops at the same moment as the Esc still sends its result: the wait
  returns it, or the extension sends the usual message.
- If a terminal failed or had a timeout, the result is a tool error.

## The `terminal_stop` tool

| Parameter | Description |
| --- | --- |
| `id` | The terminal ID. |

- The tool stops the full process tree. On POSIX systems, it sends SIGTERM
  first and SIGKILL after 2 seconds. On Windows, it stops the tree
  immediately.
- The tool returns one line of status. The extension does not send a later
  message for this terminal.
- Use this tool to restart a server, or to stop work that is not necessary.

If the user stops a terminal in `/ps`, the model receives a message about it.
This message comes with the next user prompt. It does not start a new agent
run.

## Log files

The extension writes the full output of each stream to a log file. The model
reads a log file with `read` or `grep`.

- If a result does not show all output, it gives the path of the full log:
  `full log: <path>`. While the command runs, the text is
  `full log (still written): <path>`.
- When a command moves to the background, the result gives the paths of its
  stdout and stderr logs. The model can use them to examine a server.
- The log files stay until the session ends. The extension then deletes them.
- The extension keeps a maximum of 256 MiB of log files of stopped commands.
  Past this limit, it deletes the oldest log files first. It does not delete
  the log files of a command that runs, or of the newest stopped command.
- A result does not give the path of a deleted log file.

## Use with Code Mode

In Code Mode, the model writes a JavaScript script that calls tools. The
script receives the tool results. The model receives only the output of the
script. The script has no timers.

- In a script, `bash` returns an object. It has the fields of the built-in
  tool: `output`, `truncated`, `exit_code`, and `wall_time_seconds`. It also
  has the fields `terminal_id` and `status`. If a file changed through
  `edit` or `write` during execution, `changed_files` lists the paths relative
  to the working directory.
- In a script, a non-zero exit does not cause an exception in `bash`. Examine
  `exit_code` or `status` instead.
- `exit_code` is not present while the command runs. It is also not present
  after a signal or a timeout stops the command.
- `output` contains stdout and then stderr. It holds up to 1 MiB together,
  including separators and omission markers. If output exceeds the limit,
  `truncated` is true. The tool keeps the beginning and end where space
  permits. Stdout has priority when both streams are large.
- When stdout is truncated, `full_output_path` is the path of its full log.
  When stderr is truncated, `full_stderr_path` is the path of its full log.
- If you omit `yield_time_ms`, the call waits up to 60 seconds for final
  output. If the command still runs, the promise rejects with an error
  containing the terminal ID. Use that ID to wait or stop the command.
  Running it again could repeat its side effects.
- Set `yield_time_ms` explicitly to handle early returns in the script.
  If `status` is `"running"`, the output is partial.
  Pass `terminal_id` to `terminal_wait` to collect the result, or return the
  ID to the model. The script receives no automatic follow-up.
- Set `timeout` in seconds to stop a command that can hang. This limit also
  applies after the command moves to the background.
- If Esc or the script timeout stops this wait, the command continues in the
  background. After a user interrupt the result waits for the next user prompt.
- Start a server with a top-level `bash` call, not in a script.
- A script can start more than 8 commands, for example with `Promise.all`.
  The extension runs a maximum of 8 at the same time. The other calls wait.
- In a script, `terminal_wait` returns an object with the fields `settled`,
  `running`, `alreadyReported`, and `text`. Each item in `settled` contains the
  ID, the status, and the exit code of a terminal that stopped.
- In a script, a failed terminal does not cause an exception in
  `terminal_wait`. Examine `status` instead.
- If the script ends before `terminal_wait` returns, the wait stops. The
  result then comes to the model as a usual message. No result is lost.
- If a script receives a result from `terminal_wait`, only the script has that
  result. Put the important part in the script output, for example with
  `text()`.

Example:

```js
const [test, lint] = await Promise.all([
  tools.bash({ command: "pnpm test" }),
  tools.bash({ command: "pnpm lint" }),
]);
text(`test: exit ${test.exit_code}\nlint: exit ${lint.exit_code}`);
```

## Safety rules for commands

The extension refuses some commands before they start. Each refusal tells the
correct procedure.

- **A command that only changes the shell state.** Examples are
  `cd packages/x` and `export FOO=1`. The shell stops after each call, so the
  change has no effect. The error tells you to use `working_dir`.
- **The same command again.** The extension refuses a command that is
  identical to a queued, starting or running command in the same directory. A second copy can
  cause all side effects two times.
- **A long `sleep`.** The extension refuses a `sleep N` command of 10 seconds
  or more while a background terminal runs. An `echo` after the sleep does not
  change this. A sleep does not make a result come sooner. The error tells you
  to use `terminal_wait`.

To wait for a server, poll the server in one command, for example
`until curl -fs <url>; do sleep 1; done`. The extension allows shorter sleeps.
It also allows a sleep when no background terminal runs.

If the syntax is not clear, the extension does not refuse the command.
Examples are a redirect and a command substitution. Each result also shows the
directory where the command ran.

## The `/ps` viewer

When one or more background terminals run, a status line shows above the
editor. The `/ps` command opens a full-screen view with two levels.

1. **List.** This level shows all terminals. The newest terminal is at the
   top. Running rows show time since the last output and remaining runtime
   where space permits. After 60 seconds of silence the activity label changes
   color. Silence alone never stops a command.
   - `↑`/`↓` or `j`/`k`: Select a terminal.
   - `Enter`: Open the terminal.
   - `x`: Stop the selected terminal.
   - `Esc`: Close the view.
2. **Detail.** This level has three tabs: **Info**, **stdout**, and
   **stderr**.
   - **Info** shows the full data of the call: command, directory, PID,
     status, queue time, start time, last output, remaining runtime, exit
     status, output sizes, log paths, and errors.
   - `t`, `←`/`→`, or `h`/`l`: Change the tab.
   - `↑`/`↓`, `PgUp`/`PgDn`, `g`/`G`: Scroll the output.
   - `x`: Stop the terminal.

The output tabs show new output when it comes. If you scroll up, the view
stays at that position. When a stream is larger than the memory limit, the
view reads the full log file from the disk. If you scroll above the loaded
part, the view loads earlier bytes. `G` goes back to the end of the output. A
note row shows the loaded size, the size before and after it, and the log
path.

## Design

### Output storage

- In memory, each stream keeps the first 256 KiB and the most recent output,
  to a maximum of 2 MiB. A marker shows the bytes that are not kept.
- The extension writes the full output of each stream to a log file on the
  disk. The file has the mode `0600`, in a directory with the mode `0700`.
  Each file has a maximum of 256 MiB.
- The log files stay until the session ends, with a total limit of 256 MiB.
  Refer to [Log files](#log-files).
- `/ps` reads the log file in a limited window. The window is 1 MiB at the
  end, and a maximum of 4 MiB when you scroll back.

### Output for the model

- A `bash` result shows a maximum of 16 KiB of stdout and 8 KiB of stderr.
- A completion message shows a maximum of 8 KiB of stdout and 4 KiB of stderr.
  After a failure or a timeout, it shows 16 KiB and 8 KiB.
- If the tool does not show all output, the result gives the path of the
  full log.

### Changes made while a command ran

- The extension records each successful `edit` and `write` call against
  the commands that run at that time. If a file inside the working directory
  of a command changed, the final result of that command tells it:
  `Changed while this command ran: src/lib.ts. The result may not reflect
  those changes; run the command again if they matter to it.`
- The note is in the completion message, in `terminal_wait`, and in the
  `bash` result of a command that stops during its initial wait. A tool call
  that runs in parallel can change a file during that wait. The note is also
  in `terminal_stop` if the terminal stopped before the call and its result
  was not sent. The note shows a maximum of 8 paths. It gives the number of
  the other paths.
- The note gives paths relative to the working directory of the command,
  with `/` separators on every platform.
- A change stays recorded until the terminal is removed from the history of
  32 entries. A new agent run does not remove it, because a command can start
  in one run and stop in a later run.
- The note does not cause an action. The extension does not run the command
  again, a successful result stays successful, and the extension does not
  find file dependencies. The extension does not detect changes that shell
  commands make, for example `sed -i`, `cargo fmt`, or `git apply`.

### Process trees

- On POSIX systems, each command has its own process group. The extension
  also stops child processes that redirect their output.
- On Windows, the extension creates a Job Object before each terminal starts.
  A small launcher adds itself to the job before Bash starts. All child
  processes are then in the job. When the extension closes the job handle,
  Windows stops all of them. The extension first tries `taskkill /T`.
- If the host does not allow nested jobs, the extension uses only `taskkill`.
- A shutdown or a hard timeout sends SIGTERM. After 2 seconds, it sends
  SIGKILL.
- If Pi crashes, a process-exit handler stops all managed process trees.

### Session scope

The commands `/new`, `/resume`, `/fork`, `/reload`, and quit stop all process
trees. They also remove the log directory of the session.

### Internal structure

The async core uses [Effect](https://effect.website) v4. The Node.js
`child_process` output uses callbacks. For the internal rules, refer to
[`docs/implementation-guide.md`](./docs/implementation-guide.md).

## Install

1. Install the package:

   ```bash
   pi install npm:@tian.zuo/pi-background-terminals
   ```

2. Restart Pi, or type `/reload`.

## Development

This workspace uses Effect `4.0.0-rc.117` and TypeScript 7 (`tsgo`). Do the
checks for this package only:

```bash
pnpm install --filter @tian.zuo/pi-background-terminals
cd packages/pi-background-terminals
pnpm run check
pnpm test
```

The tests do not force the process to exit. They include tests for child
processes that redirect their output, cancellation before start, and terminal
IDs for each runtime.

## License

MIT
