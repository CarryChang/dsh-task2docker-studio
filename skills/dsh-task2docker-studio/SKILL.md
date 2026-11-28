---
name: dsh-task2docker-studio
description: Offload compute to servers you control. Register an SSH-reachable runner, dispatch a command as a hardened Docker container or a private native background job, then follow status, logs, and stop. The standalone CLI supports key/agent authentication only.
license: MIT
metadata:
  version: 0.6.0
  author: CarryChang
  homepage: https://github.com/CarryChang/dsh-task2docker-studio
  keywords: remote-compute, docker, ssh, container, task-dispatch, agent-skill, security
---

# dsh-task2docker-studio — dispatch tasks to your own servers

The host is a **controller**; a registered runner does the compute. A runner is any machine reachable
over SSH. Send a command as a hardened detached Docker container or a private native background job,
then poll status, tail logs, and stop. Use this only in a trusted local agent context: the standalone
CLI does not provide DSH's user-approval service.

## Fixed workflow

1. **List runners**; if none, ask the user for the server, then **register** it with key auth.
2. **Run** — dispatch one command and receive a job id. With an image it runs in a hardened container;
   otherwise it runs natively in a private log directory. `--native` explicitly selects host execution.
3. **Status** — RUNNING / SUCCEEDED / FAILED / STOPPED / UNKNOWN plus the exit code when available.
4. **Logs** — tail recent output or follow for a bounded window.
5. **Stop** — remove the container or terminate the native process group and delete private logs.
6. **Remove runner** — only when the user asks to forget a server.

## Commands (plain Node, no dependencies)

```sh
# Key/agent authentication only.
node scripts/t2d.mjs register --name gpu-box --host 203.0.113.10 --user root --image pytorch:2.4

# Dispatch. --mount is repeatable and read-only by default; add :rw explicitly for writes.
node scripts/t2d.mjs run --runner gpu-box --command "python train.py"
node scripts/t2d.mjs run --runner gpu-box --command "python /data/src/train.py" --mount /data/src:/workspace:ro
node scripts/t2d.mjs run --runner gpu-box --command "pytest -q" --native

# Move files.
node scripts/t2d.mjs copyto    --runner gpu-box --local ./src --remote /data/src --recursive
node scripts/t2d.mjs copyfrom  --runner gpu-box --remote /data/out --local ./out --recursive

# Follow up.
node scripts/t2d.mjs list
node scripts/t2d.mjs status --job <id>
node scripts/t2d.mjs logs   --job <id> --tail 80 --follow 60
node scripts/t2d.mjs stop   --job <id>
node scripts/t2d.mjs remove --name gpu-box
```

Every command prints one JSON object: `{ ok: true, result }` or `{ ok: false, error }`, and exits non-zero
on error. Run commands from this skill directory.

## Container vs native

- Container mode uses a read-only root filesystem, bounded writable `/tmp`, no capabilities, no new
  privileges, a canonical non-root numeric UID, explicit `bash` entrypoint, runner-side `realpath`
  mount preflight, no network by default, and PID/memory/CPU limits. It is stronger
  isolation, not a dedicated hostile-code sandbox.
- Native mode runs with the remote user's full privileges. It records the real exit code and keeps
  logs in a random owner-only directory.

## Security

- State is plain JSON under `$T2D_STATE_DIR` (default `~/.dsh-task2docker`), atomically written with
  owner-only permissions on POSIX.
- Raw task commands are not persisted in the job ledger.
- SSH host-key checking is strict by default; establish trust through the normal `known_hosts` flow.
- Password authentication is intentionally unavailable in this standalone CLI. Use DSH with a
  deployment-owned `secretRef` and host allowlist when password auth is required.
- Treat returned logs as sensitive because tasks may print tokens or private data.

## Failure translation

- No runner — list and register; never guess a host.
- Job start failed — inspect unreachable host, host-key rejection, auth failure, or missing Docker.
- Status MISSING / UNKNOWN — the container/logs were removed or the host rebooted; re-dispatch only
  after the user confirms.
- Empty command — ask the user what to execute.
