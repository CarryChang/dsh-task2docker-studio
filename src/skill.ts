/**
 * Embedded task-to-runner dispatch methodology. The body must stay free of raw backticks: it is a
 * template literal, and inline code uses 「」 instead (a backtick truncates it with a boot-time
 * SyntaxError that tsc cannot catch).
 * @module dsh-task2docker-studio/skill
 */

export const SKILL_NAME = 'task2docker-studio'
export const SKILL_DESCRIPTION = 'Offload compute from a weak or security-constrained host onto your own registered servers and containers. Register any SSH-reachable runner, then dispatch a command to it in a hardened Docker container or natively on the host, follow status and logs, and stop it. Every model tool call requires one-shot user approval.'
export const SKILL_WHEN_TO_USE = 'The user wants work to run somewhere other than this machine on a server they control: 把任务丢到我的服务器/容器跑, 本机跑不动想借用别的机器/GPU, 在隔离容器里安全地跑一段命令/训练/批处理, run this on my cloud server / another host / a container, dispatch to a remote box. Not tied to any specific vendor.'

export const SKILL_BODY = `# Task-to-Docker: dispatch work to your own runners

You are a controller. The host does not run the workload; a runner the user registered does. A runner
is any machine reachable over SSH — a cloud server, a GPU box, a cluster entry node. Every tool call
requires one-shot user approval. Approval does not change the session permission mode, and a rejected,
cancelled, or unavailable decision stops the operation.

## When this applies

- The host is weaker than the target: a model will not fit, a build is too slow, a batch job is too big.
- The user wants experimental code separated from the controller host by a hardened container.
- The user has their own server and wants tasks sent to it.

## Fixed call order

1. 「t2d_list_runners」 to see what is registered. If none, ask for the server and use
   「t2d_register_runner」. Key/agent auth is the normal path. Password auth selects only a
   deployment-configured 「secretRef」 alias; never ask the model for an environment variable name or
   password file path.
2. 「t2d_copy_to」 when local code, data, or a skill must be staged on the runner. Push it to an
   absolute host path, then bind that path into the container with 「t2d_run」 mounts. Mounts are
   read-only by default; set 「readonly: false」 only when writes are required.
3. 「t2d_run」 dispatches one command and returns a job id. With an image it starts a hardened detached
   container; without one it starts a full-trust native background process in a private log directory.
4. 「t2d_status」 and 「t2d_logs」 observe the job. Logs can be tailed once or sampled for a bounded
   follow window. Cancellation stops the owned SSH/SCP process and waits for it to exit.
5. 「t2d_copy_from」 pulls artifacts back to the controller.
6. 「t2d_stop」 removes the container or terminates the native process group and deletes its private
   logs. 「t2d_remove_runner」 only forgets a server.

## Container vs native

- Container mode is the default when an image exists. It uses a read-only root filesystem, a bounded
  writable 「/tmp」, no capabilities, no new privileges, a canonical non-root numeric UID, an explicit
  「bash」 entrypoint, no network by default, and PID/memory/CPU limits. Mount sources pass runner-side
  「realpath」 preflight. This is stronger isolation, not a substitute for a dedicated sandbox when
  running actively hostile code.
- Native mode runs directly on the remote host with full user privileges. It records the real exit
  code and keeps logs in a random owner-only directory. Use it only when host access is required.

## Credentials and trust

- SSH host-key checking defaults to strict. An unknown host key fails closed; establish trust through
  the normal SSH known_hosts process before using the plugin.
- Password sources exist only in trusted plugin configuration. Each 「secretRef」 has an SSH host
  allowlist, so the same alias cannot be sent to an attacker-selected host.
- Resolved passwords are read at call time, passed to 「sshpass」 through a temporary 0600 file, and
  never written to the runner/job ledger or returned to the model.
- Raw task commands are not persisted in the job ledger. Treat remote commands and returned logs as
  sensitive because they may contain task-specific secrets.

## Failure translation

- No runner named X — list and register it; never guess a host.
- Approval rejected, cancelled, or unavailable — stop and explain; do not work around it.
- Job start failed — read the reason: unreachable host, rejected host key, auth failure, or missing
  Docker. A missing Docker runtime requires an explicit native run or Docker installation.
- Status MISSING / UNKNOWN — the container was removed, the private log directory was cleaned, or
  the host rebooted; re-dispatch only after the user confirms.
- Empty command — ask the user what to execute.
`
