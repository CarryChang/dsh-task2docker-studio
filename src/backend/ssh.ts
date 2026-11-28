/**
 * SSH data-plane: pure shell-quoting, remote-command composition and argv builders, plus a default
 * client that shells out to `ssh` / `sshpass`. The pure functions are unit-testable without spawning
 * anything; the client seam keeps the engine independent of a specific process spawner.
 * @module dsh-task2docker-studio/backend/ssh
 */

import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix, resolve } from 'node:path'
import { isIP } from 'node:net'
import { Task2DockerError, type ContainerMount, type DockerOptions, type ExecResult, type SshClient, type SshTarget } from './types.ts'
import { hardenPrivatePath } from './permissions.ts'

/** Host-key policy. Strict checking is the default; accept-new is an explicit deployment choice. */
export type HostKeyPolicy = 'strict' | 'accept-new'

/** Production SSH client options. */
export interface SshClientOptions {
  hostKeyPolicy?: HostKeyPolicy
}

/** Hardened container defaults. Network access and resource sizes remain deployment-configurable. */
export const DEFAULT_DOCKER_OPTIONS: DockerOptions = {
  network: 'none',
  pidsLimit: 256,
  memory: '2g',
  cpus: 2,
  user: '65534:65534',
  tmpfsSize: '256m',
}

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024

/** Wrap a value as a POSIX single-quoted string so it survives one shell layer verbatim. */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** Validate deployment-owned container limits before they enter a remote command. */
export function validateDockerOptions(options: DockerOptions): DockerOptions {
  if (options.network !== 'none' && options.network !== 'bridge') {
    throw new Task2DockerError('Docker network must be "none" or "bridge"; host networking is not allowed.')
  }
  if (!Number.isInteger(options.pidsLimit) || options.pidsLimit < 1 || options.pidsLimit > 4096) {
    throw new Task2DockerError('Docker pidsLimit must be an integer from 1 to 4096.')
  }
  if (!/^\d+[bBkKmMgG]$/.test(options.memory)) {
    throw new Task2DockerError('Docker memory must be a size such as 512m or 2g.')
  }
  if (!Number.isFinite(options.cpus) || options.cpus <= 0 || options.cpus > 1024) {
    throw new Task2DockerError('Docker cpus must be greater than 0 and at most 1024.')
  }
  if (!/^[1-9]\d*(?::[1-9]\d*)?$/.test(options.user)) {
    throw new Task2DockerError('Docker user must be a canonical non-root numeric UID[:GID] without leading zeroes.')
  }
  if (!/^\d+[bBkKmMgG]$/.test(options.tmpfsSize)) {
    throw new Task2DockerError('Docker tmpfsSize must be a size such as 64m or 256m.')
  }
  return options
}

/**
 * Build a hardened detached container start command. The root filesystem is read-only, `/tmp` is a
 * bounded tmpfs, capabilities are dropped, privilege escalation is disabled, and mounts are read-only
 * unless the caller explicitly sets `readonly: false`.
 * @param container - deterministic name to launch the container under.
 * @param image - container image.
 * @param cmd - the task command to run inside the container.
 * @param mounts - host paths to bind into the container.
 * @param options - validated resource and network limits.
 * @returns a single remote shell command string.
 */
export function composeContainerStart(
  container: string,
  image: string,
  cmd: string,
  mounts: ContainerMount[] = [],
  options: DockerOptions = DEFAULT_DOCKER_OPTIONS,
): string {
  const normalized = mounts.map(m => ({ ...m, host: posix.normalize(m.host), container: posix.normalize(m.container) }))
  const volumes = normalized.map(m => `-v ${shQuote(`${m.host}:${m.container}${m.readonly === false ? '' : ':ro'}`)}`).join(' ')
  const volumePart = volumes ? `${volumes} ` : ''
  const guard = normalized.map(m =>
    `resolved=$(realpath -m -- ${shQuote(m.host)}) || exit 1; `
    + 'case "$resolved" in /|/dev|/dev/*|/proc|/proc/*|/sys|/sys/*|/run|/run/*|/var/run|/var/run/*) '
    + 'echo "blocked mount host: $resolved" >&2; exit 1;; esac; ',
  ).join('')
  return `${guard}docker run -d --init `
    + `--name ${shQuote(container)} `
    + '--read-only --cap-drop=ALL --security-opt=no-new-privileges '
    + `--network ${shQuote(options.network)} --pids-limit ${options.pidsLimit} `
    + `--memory ${shQuote(options.memory)} --cpus ${options.cpus} --user ${shQuote(options.user)} `
    + `--tmpfs ${shQuote(`/tmp:rw,noexec,nosuid,size=${options.tmpfsSize}`)} `
    + `${volumePart}--entrypoint bash ${shQuote(image)} -lc ${shQuote(cmd)}`
}

/** Build a `docker inspect` that reports state and exit code as `status|exitCode`. */
export function composeContainerStatus(container: string): string {
  return `docker inspect -f '{{.State.Status}}|{{.State.ExitCode}}' ${shQuote(container)} 2>/dev/null || echo MISSING|-1`
}

/**
 * Build a bounded `docker logs` read; with `followSec` it live-samples for that window then stops, so
 * monitoring an in-container task returns within one tool call instead of blocking.
 * @param container - container name.
 * @param tail - trailing lines to include.
 * @param followSec - when set and positive, follow live for this many seconds before stopping.
 * @returns a single remote shell command string.
 */
export function composeContainerLogs(container: string, tail: number, followSec?: number): string {
  const t = Math.max(1, Math.trunc(tail))
  if (followSec && followSec > 0) {
    return `timeout -s INT ${Math.trunc(followSec)} docker logs -f --tail ${t} ${shQuote(container)} 2>&1 || true`
  }
  return `docker logs --tail ${t} ${shQuote(container)} 2>&1`
}

/** Build a container remove (force, so RUNNING containers stop too). */
export function composeContainerStop(container: string): string {
  return `if ! docker info >/dev/null 2>&1; then echo 'Docker daemon unavailable' >&2; exit 1; fi; `
    + `if docker rm -f ${shQuote(container)} >/dev/null 2>&1; then echo STOPPED; `
    + `elif docker inspect ${shQuote(container)} >/dev/null 2>&1; then echo 'Container still exists' >&2; exit 1; `
    + 'else echo GONE; fi'
}

/**
 * Build a native backgrounded run in a private random directory. A wrapper records the real command
 * exit code, and `setsid` gives the stop operation a process group to terminate.
 * @param cmd - the task command.
 * @returns a remote command that prints `pid|log|exitFile`.
 */
export function composeNativeStart(cmd: string): string {
  return 'umask 077; '
    + 'dir=$(mktemp -d /tmp/t2d-XXXXXX) || exit 1; '
    + 'log="$dir/output.log"; exit_file="$dir/exit-code"; '
    + 'nohup setsid bash -c \'bash -lc "$1" >"$2" 2>&1; code=$?; printf "%s\\n" "$code" >"$3"; exit "$code"\' '
    + `_ ${shQuote(cmd)} "$log" "$exit_file" >/dev/null 2>&1 & `
    + "printf '%s|%s|%s\\n' \"$!\" \"$log\" \"$exit_file\""
}

/** Build a native status probe from a recorded PID and exit-code file. */
export function composeNativeStatus(pid: string, exitFile: string): string {
  return `if kill -0 ${shQuote(pid)} 2>/dev/null; then echo 'RUNNING|-1'; `
    + `elif [ -f ${shQuote(exitFile)} ]; then code=$(cat ${shQuote(exitFile)} 2>/dev/null); `
    + `case "$code" in ''|*[!0-9]*) echo 'UNKNOWN|-1';; *) echo "DONE|$code";; esac; `
    + "else echo 'UNKNOWN|-1'; fi"
}

/**
 * Build a bounded tail of a native run's log; `followSec` live-samples for that window then stops.
 * @param log - private host log path.
 * @param tail - trailing lines to include.
 * @param followSec - when set and positive, follow for this many seconds before stopping.
 * @returns a single remote shell command string.
 */
export function composeNativeLogs(log: string, tail: number, followSec?: number): string {
  const t = Math.max(1, Math.trunc(tail))
  if (followSec && followSec > 0) {
    return `timeout -s INT ${Math.trunc(followSec)} tail -f -n ${t} ${shQuote(log)} 2>&1 || true`
  }
  return `tail -n ${t} ${shQuote(log)} 2>&1`
}

/** Build a native process-group stop and remove its private log directory. */
export function composeNativeStop(pid: string, log: string, exitFile: string): string {
  return `if kill -0 ${shQuote(pid)} 2>/dev/null; then `
    + `kill -TERM -- ${shQuote(`-${pid}`)} 2>/dev/null || kill -TERM ${shQuote(pid)} 2>/dev/null || { echo 'Could not signal native job' >&2; exit 1; }; `
    + 'for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do '
    + `kill -0 ${shQuote(pid)} 2>/dev/null || break; sleep 0.1; done; `
    + `if kill -0 ${shQuote(pid)} 2>/dev/null; then kill -KILL -- ${shQuote(`-${pid}`)} 2>/dev/null || kill -KILL ${shQuote(pid)} 2>/dev/null || { echo 'Could not kill native job' >&2; exit 1; }; fi; `
    + 'for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do '
    + `kill -0 ${shQuote(pid)} 2>/dev/null || break; sleep 0.1; done; `
    + `if kill -0 ${shQuote(pid)} 2>/dev/null; then echo 'Native job is still running' >&2; exit 1; fi; fi; `
    + `rm -f -- ${shQuote(log)} ${shQuote(exitFile)} || { echo 'Could not remove native logs' >&2; exit 1; }; `
    + `rmdir -- "$(dirname ${shQuote(log)})" || { echo 'Could not remove native log directory' >&2; exit 1; }; echo STOPPED`
}

/** Select the OpenSSH host-key checking value. */
function hostKeyChecking(policy: HostKeyPolicy): string {
  return policy === 'accept-new' ? 'accept-new' : 'yes'
}

/**
 * Build the `ssh` argv for public-key / agent auth (no password).
 * @param target - resolved endpoint.
 * @param remoteCommand - command to run remotely.
 * @param policy - host-key checking policy.
 * @returns argv passed to the `ssh` binary.
 */
export function buildSshArgv(target: SshTarget, remoteCommand: string, policy: HostKeyPolicy = 'strict'): string[] {
  return [
    '-o', 'BatchMode=yes',
    '-o', `StrictHostKeyChecking=${hostKeyChecking(policy)}`,
    '-o', 'ServerAliveInterval=30',
    '-p', String(target.port),
    '--', `${target.user}@${target.host}`,
    remoteCommand,
  ]
}

/**
 * Build the `sshpass` argv for password auth, reading the secret from a file, never the command line.
 * BatchMode is intentionally omitted: `BatchMode=yes` disables password authentication.
 * @param target - resolved endpoint.
 * @param remoteCommand - command to run remotely.
 * @param passwordFile - path to a 0600 file holding the password.
 * @param policy - host-key checking policy.
 * @returns argv passed to the `sshpass` binary.
 */
export function buildSshPassArgv(target: SshTarget, remoteCommand: string, passwordFile: string, policy: HostKeyPolicy = 'strict'): string[] {
  return [
    '-f', passwordFile,
    'ssh',
    '-o', `StrictHostKeyChecking=${hostKeyChecking(policy)}`,
    '-o', 'ServerAliveInterval=30',
    '-p', String(target.port),
    '--', `${target.user}@${target.host}`,
    remoteCommand,
  ]
}

/** Common `scp` options. BatchMode is used only for key authentication. */
function scpOptions(target: SshTarget, policy: HostKeyPolicy): string[] {
  const opts = ['-o', `StrictHostKeyChecking=${hostKeyChecking(policy)}`]
  if (target.auth === 'key') opts.push('-o', 'BatchMode=yes')
  opts.push('-P', String(target.port))
  return opts
}

/**
 * Build the `scp` argv that pushes a local path to the runner.
 * @param target - resolved endpoint.
 * @param localPath - source on the local host.
 * @param remotePath - path on the runner.
 * @param recursive - add `-r` for directories.
 * @param policy - host-key checking policy.
 * @returns argv passed to the `scp` binary.
 */
export function buildScpToArgv(target: SshTarget, localPath: string, remotePath: string, recursive: boolean, policy: HostKeyPolicy = 'strict'): string[] {
  return [...scpOptions(target, policy), ...(recursive ? ['-r'] : []), '--', resolve(localPath), `${target.user}@${scpHost(target.host)}:${remotePath}`]
}

/**
 * Build the `scp` argv that pulls a remote path to the local host.
 * @param target - resolved endpoint.
 * @param remotePath - path on the runner.
 * @param localPath - destination on the local host.
 * @param recursive - add `-r` for directories.
 * @param policy - host-key checking policy.
 * @returns argv passed to the `scp` binary.
 */
export function buildScpFromArgv(target: SshTarget, remotePath: string, localPath: string, recursive: boolean, policy: HostKeyPolicy = 'strict'): string[] {
  return [...scpOptions(target, policy), ...(recursive ? ['-r'] : []), '--', `${target.user}@${scpHost(target.host)}:${remotePath}`, resolve(localPath)]
}

/** Format an SCP host, adding brackets around IPv6 literals. */
function scpHost(host: string): string {
  return isIP(host) === 6 ? `[${host}]` : host
}

/** Raw process spawn seam; injected in tests to avoid launching real binaries. */
export type SpawnFn = (bin: string, argv: string[], timeoutMs: number, signal?: AbortSignal) => Promise<ExecResult>

/**
 * Default spawner: run a binary to completion, capture bounded output, hard-kill after the per-call
 * timeout, and settle cancellation only after the child exits.
 */
export function defaultSpawn(): SpawnFn {
  return (bin, argv, timeout, signal) => new Promise<ExecResult>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Task2DockerError(`${bin} was cancelled before start.`))
      return
    }
    const child = spawn(bin, argv, { windowsHide: true })
    let stdout = ''
    let stderr = ''
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false
    let failure: Task2DockerError | undefined
    let forceKill: NodeJS.Timeout | undefined

    const cleanup = (): void => {
      clearTimeout(timer)
      if (forceKill !== undefined) clearTimeout(forceKill)
      signal?.removeEventListener('abort', onAbort)
    }
    const fail = (message: string, stopSignal: NodeJS.Signals): void => {
      if (failure !== undefined) return
      failure = new Task2DockerError(message)
      child.kill(stopSignal)
      if (stopSignal === 'SIGTERM') {
        forceKill = setTimeout(() => { child.kill('SIGKILL') }, 2000)
      }
    }
    const onAbort = (): void => fail(`${bin} was cancelled and is stopping.`, 'SIGTERM')
    const timer = setTimeout(() => fail(`${bin} timed out after ${timeout}ms and was killed.`, 'SIGKILL'), timeout)
    signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length
      if (stdoutBytes > MAX_OUTPUT_BYTES) {
        fail(`${bin} exceeded the ${MAX_OUTPUT_BYTES}-byte stdout limit and was killed.`, 'SIGKILL')
        return
      }
      stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length
      if (stderrBytes > MAX_OUTPUT_BYTES) {
        fail(`${bin} exceeded the ${MAX_OUTPUT_BYTES}-byte stderr limit and was killed.`, 'SIGKILL')
        return
      }
      stderr += chunk.toString('utf8')
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(failure ?? new Task2DockerError(`Could not run ${bin}: ${error.message}`))
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      cleanup()
      if (failure !== undefined) {
        reject(failure)
        return
      }
      resolve({ ok: code === 0, exitCode: code ?? -1, stdout, stderr })
    })
  })
}

/**
 * Create the production SSH client. Password auth requires `sshpass` on the host; the secret is
 * written to a 0600 temp file and removed however the call ends, and is never returned.
 * @param timeoutMs - per-command timeout.
 * @param spawnFn - process spawner.
 * @param options - host-key policy.
 * @returns an SSH client.
 */
export function createSshClient(timeoutMs: number, spawnFn: SpawnFn = defaultSpawn(), options: SshClientOptions = {}): SshClient {
  const policy = options.hostKeyPolicy ?? 'strict'

  /** Run one authenticated binary call and clean up any ephemeral password file after process exit. */
  async function authed(
    target: SshTarget,
    bin: string,
    keyArgv: string[],
    passwordArgv: (pwFile: string) => string[],
    signal?: AbortSignal,
  ): Promise<ExecResult> {
    signal?.throwIfAborted()
    if (target.auth === 'key') return spawnFn(bin, keyArgv, timeoutMs, signal)
    if (!target.password) {
      throw new Task2DockerError(`Runner ssh target for ${target.host} uses sshpass but no password was resolved. Configure its secretRef alias.`)
    }
    const dir = mkdtempSync(join(tmpdir(), 't2d-'))
    const pwFile = join(dir, 'pw')
    try {
      hardenPrivatePath(dir, true)
      writeFileSync(pwFile, target.password, { mode: 0o600 })
      hardenPrivatePath(pwFile, false)
      return await spawnFn('sshpass', passwordArgv(pwFile), timeoutMs, signal)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  return {
    run(target, remoteCommand, signal) {
      return authed(target, 'ssh', buildSshArgv(target, remoteCommand, policy), pwFile => buildSshPassArgv(target, remoteCommand, pwFile, policy), signal)
    },
    copyTo(target, localPath, remotePath, recursive, signal) {
      const argv = buildScpToArgv(target, localPath, remotePath, recursive, policy)
      return authed(target, 'scp', argv, pwFile => ['-f', pwFile, 'scp', ...argv], signal)
    },
    copyFrom(target, remotePath, localPath, recursive, signal) {
      const argv = buildScpFromArgv(target, remotePath, localPath, recursive, policy)
      return authed(target, 'scp', argv, pwFile => ['-f', pwFile, 'scp', ...argv], signal)
    },
  }
}
