import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { SHELL_COMMAND_ENV_VAR } from "@earendil-works/pi-coding-agent";
import { shellInvocationFor } from "../src/manager.ts";

const command = "echo one\necho two";

test("argv transport appends the command after the shell args", () => {
  const invocation = shellInvocationFor({ shell: "/bin/bash", args: ["-c"] }, command);
  assert.deepEqual(invocation.args, ["-c", command]);
  assert.equal(invocation.commandInput, undefined);
  assert.equal(invocation.commandEnv, undefined);
});

test("stdin transport writes the command to stdin only", () => {
  const invocation = shellInvocationFor(
    { shell: "C:\\Windows\\System32\\bash.exe", args: ["-s"], commandTransport: "stdin" },
    command,
  );
  assert.deepEqual(invocation.args, ["-s"]);
  assert.equal(invocation.commandInput, command);
  assert.equal(invocation.commandEnv, undefined);
});

test("env transport (Pi 1.10 Git Bash) passes the command in SHELL_COMMAND_ENV_VAR", () => {
  const runner = `eval -- "$${SHELL_COMMAND_ENV_VAR}"`;
  const invocation = shellInvocationFor(
    {
      shell: "C:\\Program Files\\Git\\bin\\bash.exe",
      args: ["-c", runner],
      commandTransport: "env",
    },
    command,
  );
  assert.deepEqual(invocation.args, ["-c", runner], "the command is not appended to args");
  assert.equal(invocation.commandInput, undefined);
  assert.deepEqual(invocation.commandEnv, { [SHELL_COMMAND_ENV_VAR]: command });
});

test("env transport runs the whole multi-line command through a real bash", {
  skip: process.platform === "win32",
}, () => {
  const runner = `eval -- "$${SHELL_COMMAND_ENV_VAR}"`;
  const invocation = shellInvocationFor(
    { shell: "bash", args: ["-c", runner], commandTransport: "env" },
    command,
  );
  const result = spawnSync(invocation.shell, invocation.args, {
    env: { ...process.env, ...invocation.commandEnv },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "one\ntwo\n");
});
