/**
 * The task-to-docker engine: register any SSH-reachable runner and dispatch commands to it — in a
 * hardened Docker container when an image is available, or backgrounded on the host otherwise. It
 * composes command builders and the local ledger, and is fully unit-testable offline through an
 * injected `SshClient`.
 * @module dsh-task2docker-studio/backend/engine
 */

import { randomBytes } from 'node:crypto'
import { posix } from 'node:path'
import {
  composeContainerLogs, composeContainerStart, composeContainerStatus, composeContainerStop,
  composeNativeLogs, composeNativeStart, composeNativeStatus, composeNativeStop,
  DEFAULT_DOCKER_OPTIONS, validateDockerOptions,
} from './ssh.ts'
import {
  normalizeRunner, normalizeSecretSources, resolvePassword, Store, validateRunnerSecret,
  type RunnerInput,
} from './registry.ts'
import { Task2DockerError, type ContainerMount, type DockerOptions, type JobHandle, type JobRecord, type JobState, type RunMode, type Runner, type SshClient, type SshTarget, type SecretSources } from './types.ts'

/** Deterministic-id, clock, secret, and container-limit seams. */
export interface EngineOptions {
  /** Generates a fresh short job id. Defaults to an 8-char random token. */
  idFactory?: () => string
  /** ISO timestamp source. Defaults to the wall clock. */
  now?: () => string
  /** Deployment-owned password aliases. Model input never supplies their fields. */
  secrets?: SecretSources
  /** Hardened container resource and network settings. */
  docker?: DockerOptions
}

/** One remote command plus a non-sensitive label for the ledger. */
interface Planned {
  command: string
  request: string
  mode: RunMode
  /** Interprets the start command's stdout into a job handle. */
  handle: (stdout: string) => JobHandle
}

const IMAGE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/:@+-]*$/
const REMOTE_PATH_PATTERN = /^[A-Za-z0-9_./:@%+=,-]+$/
const NATIVE_LOG_PATTERN = /^\/tmp\/t2d-[A-Za-z0-9]{6}\/output\.log$/
const NATIVE_EXIT_PATTERN = /^\/tmp\/t2d-[A-Za-z0-9]{6}\/exit-code$/
const BLOCKED_MOUNT_HOSTS = new Set(['/', '/dev', '/proc', '/sys', '/run', '/var/run', '/run/docker.sock', '/var/run/docker.sock'])

/** Runs jobs on registered runners and keeps a local ledger so later calls can find them by id. */
export class Task2DockerEngine {
  private readonly newId: () => string
  private readonly now: () => string
  private readonly secrets: SecretSources
  private readonly docker: DockerOptions

  /**
   * @param store - runner + job persistence.
   * @param ssh - remote command executor.
   * @param options - id, clock, secret, and container-limit seams.
   */
  constructor(private readonly store: Store, private readonly ssh: SshClient, options: EngineOptions = {}) {
    this.newId = options.idFactory ?? (() => randomBytes(4).toString('hex'))
    this.now = options.now ?? (() => new Date().toISOString())
    this.secrets = normalizeSecretSources(options.secrets ?? {})
    this.docker = validateDockerOptions(options.docker ?? DEFAULT_DOCKER_OPTIONS)
  }

  /** Register (or replace) a runner from user-supplied fields; returns the stored definition. */
  registerRunner(input: RunnerInput): Runner {
    const runner = normalizeRunner(input)
    validateRunnerSecret(runner, this.secrets)
    this.store.putRunner(runner)
    return runner
  }

  /** List every registered runner. Stored runners contain only a secret alias, never a secret source. */
  listRunners(): Runner[] {
    return Object.values(this.store.runners())
  }

  /** Remove a runner by name; false when it was not present. */
  removeRunner(name: string): boolean {
    return this.store.deleteRunner(name)
  }

  /**
   * Dispatch one command to a runner and track it as a job.
   * @param args - runner name, command, optional image, host paths to mount, and native mode.
   * @param signal - cancellation for the SSH process that starts the job.
   * @returns the created job record.
   */
  async run(args: { runner: string; command: string; image?: string | undefined; native?: boolean | undefined; mounts?: ContainerMount[] | undefined }, signal?: AbortSignal): Promise<JobRecord> {
    signal?.throwIfAborted()
    const runner = this.store.getRunner(args.runner)
    if (!args.command.trim()) throw new Task2DockerError('A run needs a non-empty command.')
    const useImage = args.native ? undefined : (args.image ?? runner.defaultImage)
    if (useImage !== undefined) validateImage(useImage)
    const mounts = args.mounts ?? []
    if (mounts.length > 0 && useImage === undefined) {
      throw new Task2DockerError('mounts need a container: pass an image (or give the runner a defaultImage), or drop mounts for a native run.')
    }
    if (mounts.length > 0) validateMounts(mounts)
    const id = this.newId()
    const plan: Planned = useImage !== undefined
      ? planContainer(id, useImage, args.command, mounts, this.docker)
      : planNative(args.command)
    const result = await this.ssh.run(this.target(runner), plan.command, signal)
    if (!result.ok) {
      throw new Task2DockerError(`Failed to start the job on "${runner.name}": ${firstLine(result.stderr || result.stdout) || `exit ${result.exitCode}`}`)
    }
    const record: JobRecord = {
      id,
      runner: runner.name,
      mode: plan.mode,
      request: plan.request,
      state: 'RUNNING',
      exitCode: null,
      createdAt: this.now(),
      startedAt: this.now(),
      finishedAt: null,
      handle: plan.handle(result.stdout),
    }
    try {
      this.store.putJob(record)
    } catch (error) {
      const cleanup = await this.cleanupStarted(runner, record.handle)
      throw new Task2DockerError(`Job ${id} started on "${runner.name}" but could not be saved locally: ${error instanceof Error ? error.message : String(error)}. Remote cleanup ${cleanup}.`)
    }
    if (signal?.aborted) {
      throw new Task2DockerError(`Job ${id} started on "${runner.name}" and was saved, but the call was cancelled. Use t2d_status, t2d_logs, or t2d_stop with this job id.`)
    }
    return record
  }

  /** Re-query a job's live state, update the ledger, and return it. */
  async status(jobId: string, signal?: AbortSignal): Promise<JobRecord> {
    signal?.throwIfAborted()
    const job = this.store.getJob(jobId)
    const runner = this.store.getRunner(job.runner)
    const probe = job.handle.kind === 'container'
      ? composeContainerStatus(job.handle.container)
      : composeNativeStatus(job.handle.pid, job.handle.exitFile)
    const result = await this.ssh.run(this.target(runner), probe, signal)
    signal?.throwIfAborted()
    if (!result.ok) {
      throw new Task2DockerError(`Failed to query job "${jobId}": ${firstLine(result.stderr || result.stdout) || `exit ${result.exitCode}`}`)
    }
    const { state, exitCode } = job.handle.kind === 'container' ? parseContainerStatus(result.stdout) : parseNativeStatus(result.stdout)
    const next: JobRecord = {
      ...job,
      state,
      exitCode,
      finishedAt: state === 'RUNNING' ? null : this.now(),
    }
    return this.store.putJob(next)
  }

  /**
   * Push a local file or directory to a runner host.
   * @param args - runner name, local source, remote destination, recursive flag.
   * @param signal - cancellation for the SCP process.
   * @returns where the files landed.
   */
  async copyTo(args: { runner: string; local: string; remote: string; recursive?: boolean | undefined }, signal?: AbortSignal): Promise<{ runner: string; local: string; remote: string }> {
    validateTransferPaths(args.local, args.remote)
    const runner = this.store.getRunner(args.runner)
    const result = await this.ssh.copyTo(this.target(runner), args.local, args.remote, args.recursive ?? false, signal)
    signal?.throwIfAborted()
    if (!result.ok) throw new Task2DockerError(`copy to "${runner.name}" failed: ${firstLine(result.stderr || result.stdout) || `exit ${result.exitCode}`}`)
    return { runner: runner.name, local: args.local, remote: args.remote }
  }

  /**
   * Pull a file or directory from a runner host back to the local machine.
   * @param args - runner name, remote source, local destination, recursive flag.
   * @param signal - cancellation for the SCP process.
   * @returns where the files landed.
   */
  async copyFrom(args: { runner: string; remote: string; local: string; recursive?: boolean | undefined }, signal?: AbortSignal): Promise<{ runner: string; remote: string; local: string }> {
    validateTransferPaths(args.local, args.remote)
    const runner = this.store.getRunner(args.runner)
    const result = await this.ssh.copyFrom(this.target(runner), args.remote, args.local, args.recursive ?? false, signal)
    signal?.throwIfAborted()
    if (!result.ok) throw new Task2DockerError(`copy from "${runner.name}" failed: ${firstLine(result.stderr || result.stdout) || `exit ${result.exitCode}`}`)
    return { runner: runner.name, remote: args.remote, local: args.local }
  }

  /** Read bounded job output; `followSec` live-samples for that window. */
  async logs(jobId: string, tail: number, followSec?: number, signal?: AbortSignal): Promise<{ output: string }> {
    signal?.throwIfAborted()
    const job = this.store.getJob(jobId)
    const runner = this.store.getRunner(job.runner)
    const probe = job.handle.kind === 'container'
      ? composeContainerLogs(job.handle.container, tail, followSec)
      : composeNativeLogs(job.handle.log, tail, followSec)
    const result = await this.ssh.run(this.target(runner), probe, signal)
    signal?.throwIfAborted()
    if (!result.ok) {
      throw new Task2DockerError(`Failed to read logs for job "${jobId}": ${firstLine(result.stderr || result.stdout) || `exit ${result.exitCode}`}`)
    }
    return { output: result.stdout }
  }

  /** Stop a job, remove its container or private native log directory, and mark it stopped. */
  async stop(jobId: string, signal?: AbortSignal): Promise<JobRecord> {
    signal?.throwIfAborted()
    const job = this.store.getJob(jobId)
    const runner = this.store.getRunner(job.runner)
    const probe = job.handle.kind === 'container'
      ? composeContainerStop(job.handle.container)
      : composeNativeStop(job.handle.pid, job.handle.log, job.handle.exitFile)
    const result = await this.ssh.run(this.target(runner), probe, signal)
    signal?.throwIfAborted()
    if (!result.ok) {
      throw new Task2DockerError(`Failed to stop job "${jobId}": ${firstLine(result.stderr || result.stdout) || `exit ${result.exitCode}`}`)
    }
    const next: JobRecord = { ...job, state: 'STOPPED', exitCode: null, finishedAt: this.now() }
    return this.store.putJob(next)
  }

  /** Best-effort cleanup when a started job cannot be recorded locally. */
  private async cleanupStarted(runner: Runner, handle: JobHandle): Promise<string> {
    const probe = handle.kind === 'container'
      ? composeContainerStop(handle.container)
      : composeNativeStop(handle.pid, handle.log, handle.exitFile)
    try {
      const result = await this.ssh.run(this.target(runner), probe)
      return result.ok ? 'was requested' : 'failed'
    } catch (error) {
      return `failed: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  /** Resolve an ephemeral SSH target, including the password at call time. */
  private target(runner: Runner): SshTarget {
    return {
      host: runner.host,
      port: runner.port,
      user: runner.user,
      auth: runner.auth,
      password: resolvePassword(runner, this.secrets),
    }
  }
}

function validateImage(image: string): void {
  if (image.length > 255 || !IMAGE_PATTERN.test(image)) {
    throw new Task2DockerError('Container image must be a Docker image reference without whitespace, shell characters, or a leading dash.')
  }
}

function validateAbsolutePosixPath(value: string, subject: string): void {
  if (!value.startsWith('/') || value.length > 4096 || /[\0\r\n]/.test(value) || value.split('/').includes('..')) {
    throw new Task2DockerError(`${subject} must be an absolute POSIX path without control characters or parent traversal.`)
  }
}

function validateMounts(mounts: ContainerMount[]): void {
  for (const mount of mounts) {
    validateAbsolutePosixPath(mount.host, 'Mount host path')
    validateAbsolutePosixPath(mount.container, 'Mount container path')
    if (BLOCKED_MOUNT_HOSTS.has(posix.normalize(mount.host))) {
      throw new Task2DockerError(`Mount host path "${mount.host}" is blocked because it can expose host control interfaces.`)
    }
    if (mount.container === '/') {
      throw new Task2DockerError('Mounting over the container root filesystem is not allowed.')
    }
  }
}

function validateTransferPaths(local: string, remote: string): void {
  if (!local.trim() || /[\0\r\n]/.test(local)) {
    throw new Task2DockerError('copy needs a non-empty local path without control characters.')
  }
  if (!remote.startsWith('/') || remote.length > 4096 || !REMOTE_PATH_PATTERN.test(remote) || remote.split('/').includes('..')) {
    throw new Task2DockerError('Remote copy path must be an absolute POSIX path without whitespace, shell characters, or parent traversal.')
  }
}

function planContainer(id: string, image: string, command: string, mounts: ContainerMount[], options: DockerOptions): Planned {
  const container = `t2d-${id}`
  return {
    mode: 'container',
    command: composeContainerStart(container, image, command, mounts, options),
    request: `docker run ${image}`,
    handle: () => ({ kind: 'container', container }),
  }
}

function planNative(command: string): Planned {
  return {
    mode: 'native',
    command: composeNativeStart(command),
    request: 'nohup background command',
    handle: parseNativeHandle,
  }
}

function parseNativeHandle(stdout: string): JobHandle {
  const [pid, log, exitFile, extra] = stdout.trim().split('|')
  if (pid === undefined || log === undefined || exitFile === undefined || extra !== undefined || !/^\d+$/.test(pid) || !NATIVE_LOG_PATTERN.test(log) || !NATIVE_EXIT_PATTERN.test(exitFile) || log.slice(0, log.lastIndexOf('/')) !== exitFile.slice(0, exitFile.lastIndexOf('/'))) {
    throw new Task2DockerError('The runner returned an invalid native job handle; the task may have started but cannot be tracked safely.')
  }
  return { kind: 'native', pid, log, exitFile }
}

function parseContainerStatus(stdout: string): { state: JobState; exitCode: number | null } {
  const [status, code] = stdout.trim().split('|')
  if (status === 'running') return { state: 'RUNNING', exitCode: null }
  if (status === 'MISSING') return { state: 'UNKNOWN', exitCode: null }
  const exit = Number.parseInt(code ?? '-1', 10)
  return { state: Number.isNaN(exit) ? 'UNKNOWN' : exit === 0 ? 'SUCCEEDED' : 'FAILED', exitCode: Number.isNaN(exit) ? null : exit }
}

function parseNativeStatus(stdout: string): { state: JobState; exitCode: number | null } {
  const [status, code] = stdout.trim().split('|')
  if (status === 'RUNNING') return { state: 'RUNNING', exitCode: null }
  if (status !== 'DONE' || code === undefined || !/^\d+$/.test(code)) return { state: 'UNKNOWN', exitCode: null }
  const exitCode = Number.parseInt(code, 10)
  return { state: exitCode === 0 ? 'SUCCEEDED' : 'FAILED', exitCode }
}

/** First non-empty line, for a compact failure reason. */
function firstLine(text: string): string {
  return text.split(/\r?\n/)[0]?.trim() ?? ''
}
