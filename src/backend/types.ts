/**
 * Shared data types and the typed user error for the task-to-docker backend. These modules are
 * deliberately free of any DeepSeek Harness import so the dispatch logic can be unit-tested and
 * reused outside a running harness. The engine is vendor-neutral: a runner is any machine the user
 * controls and can reach over SSH, with optional Docker for containerized isolation.
 * @module dsh-task2docker-studio/backend/types
 */

/** How the host authenticates to a runner over SSH. Secrets are never stored inline. */
export type AuthKind = 'key' | 'sshpass'

/** A deployment-owned password source. Model input may select its alias but never its fields. */
export interface SecretSource {
  /** Environment variable containing the password. Exactly one of env or file is required. */
  env?: string | undefined
  /** Owner-only regular file containing the password. Exactly one of env or file is required. */
  file?: string | undefined
  /** SSH hosts permitted to receive this secret. */
  hosts: string[]
}

/** Deployment-owned secret aliases keyed by a short stable name. */
export type SecretSources = Record<string, SecretSource>

/**
 * A compute runner the user registers: an SSH-reachable machine. When `defaultImage` is set, runs are
 * containerized by default; otherwise commands run directly on the host.
 */
export interface Runner {
  /** Stable user-chosen handle used by every other tool. */
  name: string
  /** SSH host or IP of the server/cluster entry point. */
  host: string
  /** SSH port; defaults to 22. */
  port: number
  /** SSH user; defaults to root. */
  user: string
  /** Authentication strategy. `sshpass` needs a deployment-owned `secretRef`; `key` uses the agent/keys. */
  auth: AuthKind
  /** Alias of a deployment-owned secret source. The alias is bound to an SSH host allowlist. */
  secretRef?: string | undefined
  /** Container image used when a run asks for isolation; omit to run natively. */
  defaultImage?: string | undefined
  /** Free-form tags for selection and grouping. */
  labels: string[]
}

/** A resolved SSH endpoint plus the secret the executor needs at call time. */
export interface SshTarget {
  host: string
  port: number
  user: string
  auth: AuthKind
  /** Password for `sshpass` auth; present only in the moment of a call. Never returned to the model. */
  password?: string | undefined
}

/** Whether a job runs in a container (detached) or directly on the host (backgrounded). */
export type RunMode = 'container' | 'native'

/** A host path mounted into a container at dispatch time; mounts are read-only unless explicitly enabled. */
export interface ContainerMount {
  /** Absolute path on the runner host (typically staged there by t2d_copy_to). */
  host: string
  /** Absolute mount point inside the container. */
  container: string
  /** Allow writes through this mount only when explicitly true. Defaults to read-only. */
  readonly?: boolean | undefined
}

/** Resource and filesystem limits applied to every container run. */
export interface DockerOptions {
  /** Container network mode. `none` is the default; `bridge` permits configured external networking. */
  network: 'none' | 'bridge'
  /** Maximum number of container processes. */
  pidsLimit: number
  /** Container memory limit, for example `2g`. */
  memory: string
  /** Container CPU limit. */
  cpus: number
  /** Non-root container user. */
  user: string
  /** Size of the private writable `/tmp` tmpfs. */
  tmpfsSize: string
}

/** Lifecycle states a dispatched job can be observed in. */
export type JobState = 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'STOPPED' | 'UNKNOWN'

/** The handle needed to poll, tail or stop one tracked job. */
export type JobHandle =
  | { kind: 'container'; container: string }
  | { kind: 'native'; pid: string; log: string; exitFile: string }

/** A dispatched job, persisted in the runner's local ledger so later calls can find them by id. */
export interface JobRecord {
  id: string
  runner: string
  mode: RunMode
  /** Non-sensitive launch summary. Raw task commands are never persisted here. */
  request: string
  state: JobState
  exitCode: number | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  handle: JobHandle
}

/** Result of one SSH command: captured streams and the remote exit code. */
export interface ExecResult {
  ok: boolean
  exitCode: number
  stdout: string
  stderr: string
}

/**
 * Executes remote commands and file transfers against a runner. The production implementation shells out
 * to `ssh` / `scp` (through `sshpass` for password auth); tests inject a fake so the engine runs offline.
 * Every operation observes cancellation and settles only after its owned process has exited.
 */
export interface SshClient {
  /**
   * @param target - resolved SSH endpoint (may carry an ephemeral password).
   * @param remoteCommand - a single shell command string to run on the host.
   * @param signal - cancellation for the owned SSH process.
   * @returns captured stdout/stderr and the remote exit code.
   */
  run(target: SshTarget, remoteCommand: string, signal?: AbortSignal): Promise<ExecResult>
  /**
   * Push a local file or directory to the runner host.
   * @param target - resolved SSH endpoint.
   * @param localPath - path on the host running this plugin.
   * @param remotePath - destination path on the runner.
   * @param recursive - copy directories recursively.
   * @param signal - cancellation for the owned SCP process.
   * @returns the transfer result.
   */
  copyTo(target: SshTarget, localPath: string, remotePath: string, recursive: boolean, signal?: AbortSignal): Promise<ExecResult>
  /**
   * Pull a remote file or directory to the local host.
   * @param target - resolved SSH endpoint.
   * @param remotePath - source path on the runner.
   * @param localPath - destination path on the host.
   * @param recursive - copy directories recursively.
   * @param signal - cancellation for the owned SCP process.
   * @returns the transfer result.
   */
  copyFrom(target: SshTarget, remotePath: string, localPath: string, recursive: boolean, signal?: AbortSignal): Promise<ExecResult>
}

/** A typed, actionable failure surfaced to the model as `ok:false`. */
export class Task2DockerError extends Error {
  /** Marks the failure as an expected, actionable condition rather than an internal crash. */
  readonly actionable = true

  /**
   * @param message - localized, actionable explanation the model can relay verbatim.
   */
  constructor(message: string) {
    super(message)
    this.name = 'Task2DockerError'
  }
}
