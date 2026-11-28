---
name: task2docker-studio
description: "Offload compute to user-controlled SSH runners with mandatory one-shot tool approval, deployment-bound credentials, hardened containers, cancellable SSH/SCP, and tracked status."
---

# Task-to-Docker: dispatch work to your own runners

You are a controller. The host does not run the workload; a registered runner does. Every `t2d_*`
tool call requires one-shot user approval. Rejected, cancelled, or unavailable approval stops the
operation and must not be worked around.

## Workflow

1. `t2d_list_runners`; if needed, `t2d_register_runner` with key auth or a configured `secretRef`.
2. `t2d_copy_to` stages local code/data on an absolute runner path.
3. `t2d_run` starts a tracked job. Mounts are read-only unless `readonly: false` is explicit.
4. `t2d_status` and `t2d_logs` observe state, exit code, and bounded output.
5. `t2d_copy_from` retrieves artifacts.
6. `t2d_stop` removes the container or terminates the native process group and deletes private logs.
7. `t2d_remove_runner` only forgets a server.

## Execution policy

- Container mode is default when an image exists: read-only root filesystem, bounded `/tmp`, no
  capabilities, no new privileges, canonical non-root numeric UID, explicit `bash` entrypoint, no
  network by default, PID/memory/CPU limits, and runner-side `realpath` mount preflight.
- This is stronger isolation, not a dedicated hostile-code sandbox.
- Native mode is full-trust remote host execution. It records the real exit code and uses a random
  owner-only log directory.
- SSH host-key checking is strict by default. Unknown host keys fail closed.
- Cancellation stops the owned SSH/SCP process and waits for it to exit.

## Credentials

- Key/agent auth is the normal path and stores no secret.
- Password auth selects only a deployment-owned `secretRef`; never request an environment variable
  name or password file path from the model.
- Each alias has an SSH host allowlist. Resolved passwords never enter the ledger or tool output.
- Raw task commands are not persisted. Returned logs may still contain task secrets.

## Failures

- No runner: list and register; never guess a host.
- Approval denied/cancelled/unavailable: stop and explain.
- Missing Docker: ask whether to install it or explicitly use native mode.
- `MISSING` / `UNKNOWN`: the container or private logs may have been removed, or the host rebooted.
- Empty command: ask what to execute.
