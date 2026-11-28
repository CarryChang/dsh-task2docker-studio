/**
 * File-backed store for registered runners and dispatched jobs. Model input selects only deployment-owned
 * secret aliases; the alias is bound to an SSH host allowlist and the password is resolved at call time.
 * The ledger is plain JSON under the plugin's state directory.
 * @module dsh-task2docker-studio/backend/registry
 */

import {
  closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { Task2DockerError, type JobRecord, type Runner, type SecretSource, type SecretSources } from './types.ts'
import { hardenPrivatePath } from './permissions.ts'

/** Shape accepted when registering a runner; only `name` and `host` are mandatory. */
export interface RunnerInput {
  name: string
  host: string
  port?: number | undefined
  user?: string | undefined
  auth?: 'key' | 'sshpass' | undefined
  secretRef?: string | undefined
  defaultImage?: string | undefined
  labels?: string[] | undefined
}

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const USER_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/
const HOST_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/
const ENV_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
const BLOCKED_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
const MAX_PASSWORD_BYTES = 16_384

/** Validate and normalize an SSH host or IP address. */
function normalizeHost(value: string, subject: string): string {
  const host = value.trim()
  if (!host || host.length > 253 || !HOST_PATTERN.test(host)) {
    throw new Task2DockerError(`${subject} must be a hostname or IP address without whitespace, shell characters, or a leading dash.`)
  }
  return host
}

/**
 * Fill defaults and reject an unusable runner definition before anything is stored.
 * @param input - raw runner fields.
 * @returns a normalized {@link Runner}.
 */
export function normalizeRunner(input: RunnerInput): Runner {
  const name = input.name.trim()
  const host = normalizeHost(input.host, `Runner "${name}" host`)
  if (!NAME_PATTERN.test(name) || BLOCKED_KEYS.has(name)) {
    throw new Task2DockerError('Runner name must be 1-64 letters, digits, dots, underscores, or hyphens and start with a letter or digit.')
  }
  const user = input.user?.trim() || 'root'
  if (!USER_PATTERN.test(user)) {
    throw new Task2DockerError('SSH user must be 1-64 letters, digits, dots, underscores, or hyphens and start with a letter, digit, or underscore.')
  }
  const port = input.port ?? 22
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Task2DockerError('SSH port must be an integer from 1 to 65535.')
  }
  const auth = input.auth ?? 'key'
  if (auth === 'sshpass') {
    if (!input.secretRef || !NAME_PATTERN.test(input.secretRef)) {
      throw new Task2DockerError('Password auth needs a deployment-owned secretRef alias; raw environment variable names and file paths are not accepted.')
    }
  } else if (input.secretRef !== undefined) {
    throw new Task2DockerError('secretRef is only valid with sshpass auth.')
  }
  return {
    name,
    host,
    port,
    user,
    auth,
    ...(input.secretRef !== undefined ? { secretRef: input.secretRef } : {}),
    ...(input.defaultImage !== undefined ? { defaultImage: input.defaultImage } : {}),
    labels: input.labels ?? [],
  }
}

/**
 * Validate deployment-owned secret aliases and their host allowlists.
 * @param input - secret aliases from trusted plugin configuration.
 * @returns a normalized alias map safe for model selection.
 */
export function normalizeSecretSources(input: Record<string, SecretSource>): SecretSources {
  const result: SecretSources = {}
  for (const [rawAlias, source] of Object.entries(input)) {
    const alias = rawAlias.trim()
    if (!NAME_PATTERN.test(alias) || BLOCKED_KEYS.has(alias)) {
      throw new Task2DockerError(`Secret alias "${rawAlias}" must be 1-64 letters, digits, dots, underscores, or hyphens and start with a letter or digit.`)
    }
    const hasEnv = source.env !== undefined && source.env.length > 0
    const hasFile = source.file !== undefined && source.file.length > 0
    if (hasEnv === hasFile) {
      throw new Task2DockerError(`Secret alias "${alias}" must set exactly one of env or file.`)
    }
    if (hasEnv && !ENV_PATTERN.test(source.env ?? '')) {
      throw new Task2DockerError(`Secret alias "${alias}" has an invalid environment variable name.`)
    }
    if (hasFile && /\0/.test(source.file ?? '')) {
      throw new Task2DockerError(`Secret alias "${alias}" has an invalid password file path.`)
    }
    if (!Array.isArray(source.hosts) || source.hosts.length === 0) {
      throw new Task2DockerError(`Secret alias "${alias}" needs at least one allowed SSH host.`)
    }
    const hosts = [...new Set(source.hosts.map(host => normalizeHost(host, `Secret alias "${alias}" host`)))]
    result[alias] = {
      ...(hasEnv ? { env: source.env } : {}),
      ...(hasFile ? { file: source.file } : {}),
      hosts,
    }
  }
  return result
}

/** Reject a runner whose secret alias is unknown or not allowed for its SSH host. */
export function validateRunnerSecret(runner: Runner, sources: SecretSources): void {
  if (runner.auth !== 'sshpass') return
  const source = runner.secretRef === undefined ? undefined : sources[runner.secretRef]
  if (source === undefined) {
    throw new Task2DockerError(`Runner "${runner.name}" selects unknown secret alias "${runner.secretRef ?? ''}". Configure it in the plugin's trusted secrets map.`)
  }
  if (!source.hosts.includes(runner.host)) {
    throw new Task2DockerError(`Secret alias "${runner.secretRef}" is not allowed for SSH host "${runner.host}".`)
  }
}

/**
 * Resolve a runner's SSH password now, from its deployment-owned alias. The alias must be bound to the
 * runner host, and a file source must be a regular owner-only file on POSIX systems.
 * @param runner - a stored runner.
 * @param sources - trusted secret aliases.
 * @param env - process environment to read (injectable for tests).
 * @param readFile - file reader for `file` sources (injectable for tests).
 * @returns the password, or undefined for key-based auth.
 */
export function resolvePassword(
  runner: Runner,
  sources: SecretSources,
  env: Record<string, string | undefined> = process.env,
  readFile: (path: string) => string = p => readFileSync(p, 'utf8'),
): string | undefined {
  if (runner.auth !== 'sshpass') return undefined
  validateRunnerSecret(runner, sources)
  const alias = runner.secretRef
  const source = alias === undefined ? undefined : sources[alias]
  if (source === undefined) {
    throw new Task2DockerError(`Runner "${runner.name}" has no resolvable secret alias.`)
  }
  if (source.env !== undefined) {
    const value = env[source.env]
    if (!value) {
      throw new Task2DockerError(`Runner "${runner.name}" reads its password from $${source.env}, which is empty right now.`)
    }
    if (Buffer.byteLength(value) > MAX_PASSWORD_BYTES) {
      throw new Task2DockerError(`Runner "${runner.name}" password exceeds the ${MAX_PASSWORD_BYTES}-byte limit.`)
    }
    return value
  }
  const path = source.file
  if (path === undefined) {
    throw new Task2DockerError(`Secret alias "${runner.secretRef}" has no password source.`)
  }
  if (!existsSync(path)) {
    throw new Task2DockerError(`Password file for runner "${runner.name}" does not exist.`)
  }
  const info = lstatSync(path)
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Task2DockerError(`Password file for runner "${runner.name}" must be a regular file, not a symlink.`)
  }
  if (process.platform === 'win32') hardenPrivatePath(path, false)
  if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
    throw new Task2DockerError(`Password file for runner "${runner.name}" must not be accessible by group or other users; run chmod 600 on it.`)
  }
  if (info.size > MAX_PASSWORD_BYTES) {
    throw new Task2DockerError(`Password file for runner "${runner.name}" exceeds the ${MAX_PASSWORD_BYTES}-byte limit.`)
  }
  const password = readFile(path).replace(/\r?\n$/, '')
  if (!password) {
    throw new Task2DockerError(`Password file for runner "${runner.name}" is empty.`)
  }
  return password
}

type StoredRunner = Runner & { passwordEnv?: string; passwordFile?: string }

/** Reads and writes the runner and job JSON files for a state directory. */
export class Store {
  /**
   * @param stateDir - directory holding runners.json and jobs.json; created on demand.
   */
  constructor(private readonly stateDir: string) {}

  private file(name: string): string {
    return join(this.stateDir, name)
  }

  private ensureStateDir(): void {
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 })
    const info = lstatSync(this.stateDir)
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Task2DockerError(`State directory ${this.stateDir} must be a real directory, not a symlink.`)
    }
    hardenPrivatePath(this.stateDir, true)
  }

  private readMap<T>(name: string): Record<string, T> {
    this.ensureStateDir()
    const path = this.file(name)
    if (!existsSync(path)) return {}
    const info = lstatSync(path)
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Task2DockerError(`State file ${path} must be a regular file, not a symlink.`)
    }
    hardenPrivatePath(path, false)
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Task2DockerError(`State file ${path} must contain a JSON object.`)
      }
      return parsed as Record<string, T>
    } catch (error) {
      if (error instanceof Task2DockerError) throw error
      throw new Task2DockerError(`State file ${path} is not valid JSON; fix or remove it before using the plugin.`)
    }
  }

  private writeMap<T>(name: string, data: Record<string, T>): void {
    this.ensureStateDir()
    const path = this.file(name)
    const temp = join(this.stateDir, `.${name}.${randomBytes(6).toString('hex')}.tmp`)
    let fd: number | undefined
    try {
      fd = openSync(temp, 'wx', 0o600)
      writeFileSync(fd, JSON.stringify(data, null, 2), { encoding: 'utf8' })
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      hardenPrivatePath(temp, false)
      renameSync(temp, path)
    } catch (error) {
      if (fd !== undefined) closeSync(fd)
      rmSync(temp, { force: true })
      throw error
    }
  }

  /** All registered runners, keyed by name. Legacy raw password pointers are rejected. */
  runners(): Record<string, Runner> {
    const stored = this.readMap<StoredRunner>('runners.json')
    const runners: Record<string, Runner> = {}
    for (const [key, value] of Object.entries(stored)) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Task2DockerError(`State file runner "${key}" must be an object.`)
      }
      if ('passwordEnv' in value || 'passwordFile' in value) {
        throw new Task2DockerError(`Runner "${key}" uses the removed passwordEnv/passwordFile format. Re-register it with a deployment-owned secretRef alias.`)
      }
      const runner = normalizeRunner(value)
      if (runner.name !== key) throw new Task2DockerError(`State file runner key "${key}" does not match its name "${runner.name}".`)
      runners[key] = runner
    }
    return runners
  }

  /** Look up one runner by name; reject with an actionable message when absent. */
  getRunner(name: string): Runner {
    const runners = this.runners()
    const runner = runners[name]
    if (!runner) {
      const known = Object.keys(runners).join(', ') || 'none yet'
      throw new Task2DockerError(`No runner named "${name}" is registered. Registered: ${known}. Use t2d_register_runner first.`)
    }
    return runner
  }

  /** Insert or replace a runner, then return the current snapshot. */
  putRunner(runner: Runner): Record<string, Runner> {
    const all = this.runners()
    all[runner.name] = runner
    this.writeMap('runners.json', all)
    return all
  }

  /** Delete a runner by name; false when it was not present. */
  deleteRunner(name: string): boolean {
    const all = this.runners()
    if (!(name in all)) return false
    delete all[name]
    this.writeMap('runners.json', all)
    return true
  }

  /** All tracked jobs, keyed by id. */
  jobs(): Record<string, JobRecord> {
    return this.readMap<JobRecord>('jobs.json')
  }

  /** Insert or replace a job record, then return it. */
  putJob(job: JobRecord): JobRecord {
    const all = this.jobs()
    all[job.id] = job
    this.writeMap('jobs.json', all)
    return job
  }

  /** Look up a job by id; reject when absent. */
  getJob(id: string): JobRecord {
    const job = this.jobs()[id]
    if (!job) throw new Task2DockerError(`No job "${id}" in the ledger. Start one with t2d_run, or check earlier ids.`)
    return job
  }

  /** Remove the whole state directory (used by tests and a future reset tool). */
  clear(): void {
    rmSync(this.stateDir, { recursive: true, force: true })
  }
}
