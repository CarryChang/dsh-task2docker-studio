/**
 * dsh-task2docker-studio Cordis plugin entry. Registers the task-to-runner dispatch skill and nine
 * vendor-neutral t2d_* tools. Every model call requires a one-shot user approval. Credentials are
 * deployment-owned aliases bound to SSH host allowlists; resolved passwords never reach tool output.
 * @module dsh-task2docker-studio
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'
import { SKILL_NAME, SKILL_DESCRIPTION, SKILL_WHEN_TO_USE, SKILL_BODY } from './skill.ts'
import { createSshClient, type HostKeyPolicy } from './backend/ssh.ts'
import { Store, normalizeSecretSources, type RunnerInput } from './backend/registry.ts'
import { Task2DockerEngine } from './backend/engine.ts'
import { Task2DockerError, type ContainerMount, type DockerOptions, type SecretSource } from './backend/types.ts'

export const name = 'task2docker'
export const inject = ['skills', 'tools', 'approval']

/** One preloaded runner supplied through cordis.yml. */
export interface PreloadRunner {
  name: string
  host: string
  port: number
  user: string
  auth: string
  secretRef: string
  defaultImage: string
  labels: string[]
}

/** Trusted password-source configuration. Empty env/file fields mean the other field is used. */
export interface SecretSourceConfig {
  env: string
  file: string
  hosts: string[]
}

/** Container limits exposed to deployment configuration. */
export interface DockerConfig {
  network: 'none' | 'bridge'
  pidsLimit: number
  memory: string
  cpus: number
  user: string
  tmpfsSize: string
}

/** Deployment configuration for the plugin. */
export interface Config {
  /** Directory holding runners.json and jobs.json; empty means ~/.dsh-task2docker. */
  stateDir: string
  /** Per-command SSH timeout in seconds. */
  sshTimeoutSec: number
  /** SSH host-key policy. Strict checking is the default. */
  sshHostKeyPolicy: HostKeyPolicy
  /** Trusted password aliases. Models may select an alias but cannot edit its source or host allowlist. */
  secrets: Record<string, SecretSourceConfig>
  /** Hardened container limits. */
  docker: DockerConfig
  /** Runners registered on load. */
  runners: PreloadRunner[]
}

export const Config: z<Config> = z.object({
  stateDir: z.string().default(''),
  sshTimeoutSec: z.number().default(60),
  sshHostKeyPolicy: z.union(['strict', 'accept-new'] as const).default('strict'),
  secrets: z.dict(z.object({
    env: z.string().default(''),
    file: z.string().default(''),
    hosts: z.array(z.string()).default([]),
  }), z.string()).default({}),
  docker: z.object({
    network: z.union(['none', 'bridge'] as const).default('none'),
    pidsLimit: z.number().default(256),
    memory: z.string().default('2g'),
    cpus: z.number().default(2),
    user: z.string().default('65534:65534'),
    tmpfsSize: z.string().default('256m'),
  }).default({}),
  runners: z.array(z.object({
    name: z.string(),
    host: z.string(),
    port: z.number().default(22),
    user: z.string().default('root'),
    auth: z.string().default('key'),
    secretRef: z.string().default(''),
    defaultImage: z.string().default(''),
    labels: z.array(z.string()).default([]),
  })).default([]),
})

/** Build a fresh engine bound to trusted configuration. */
function buildEngine(config: Config): Task2DockerEngine {
  const stateDir = config.stateDir || join(homedir(), '.dsh-task2docker')
  const secrets = Object.fromEntries(Object.entries(config.secrets).map(([alias, source]) => [alias, {
    ...(source.env ? { env: source.env } : {}),
    ...(source.file ? { file: source.file } : {}),
    hosts: source.hosts,
  } satisfies SecretSource]))
  const docker: DockerOptions = {
    network: config.docker.network,
    pidsLimit: config.docker.pidsLimit,
    memory: config.docker.memory,
    cpus: config.docker.cpus,
    user: config.docker.user,
    tmpfsSize: config.docker.tmpfsSize,
  }
  const ssh = createSshClient(Math.max(1, config.sshTimeoutSec) * 1000, undefined, { hostKeyPolicy: config.sshHostKeyPolicy })
  return new Task2DockerEngine(new Store(stateDir), ssh, { secrets: normalizeSecretSources(secrets), docker })
}

function emptyToUndefined(value: string | undefined): string | undefined {
  return value && value.length ? value : undefined
}

/** Request a one-shot approval and re-check cancellation before any effect starts. */
async function approve(ctx: Context, exec: ToolRunContext, reason: string): Promise<void> {
  if (exec.agent === undefined) throw new Task2DockerError('This tool requires an agent session for user approval.')
  const outcome = await ctx.approval.request({
    agent: exec.agent,
    toolName: exec.name,
    callId: exec.callId,
    reason,
    signal: exec.signal,
  })
  if (outcome !== 'allowed-once') {
    throw new Task2DockerError(`The operation was not approved (${outcome}); nothing was changed.`)
  }
  exec.signal.throwIfAborted()
}

/** Wrap an approved engine call so typed user errors become ok:false results instead of crashes. */
async function guarded(run: (signal?: AbortSignal) => Promise<unknown> | unknown, signal?: AbortSignal): Promise<string> {
  try {
    signal?.throwIfAborted()
    return JSON.stringify({ ok: true, result: await run(signal) })
  } catch (error) {
    const message = error instanceof Task2DockerError || error instanceof Error ? error.message : String(error)
    return JSON.stringify({ ok: false, error: message })
  }
}

const jsonRender = (_args: unknown, value: string) => [
  { type: 'text' as const, text: JSON.stringify(JSON.parse(value), null, 2) },
]

const STRING_PARAM = { type: 'string' } as const

/**
 * Register the methodology skill, nine approved task-to-runner tools, and preloaded runners.
 * @param ctx - registrant context carrying skill, tool, and approval services.
 * @param config - state, SSH, secret, container, and runner configuration.
 * @returns when the plugin is ready.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  ctx.effect(() => ctx.skills.register({
    name: SKILL_NAME,
    description: SKILL_DESCRIPTION,
    whenToUse: SKILL_WHEN_TO_USE,
    content: SKILL_BODY,
    source: 'bundled',
    invocation: { modelInvocable: true, userInvocable: true },
  }))

  const engine = buildEngine(config)
  for (const r of config.runners) {
    const input: RunnerInput = {
      name: r.name,
      host: r.host,
      port: r.port,
      user: r.user,
      auth: r.auth === 'sshpass' ? 'sshpass' : 'key',
      secretRef: emptyToUndefined(r.secretRef),
      defaultImage: emptyToUndefined(r.defaultImage),
      labels: r.labels,
    }
    engine.registerRunner(input)
  }

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 't2d_register_runner',
    description: 'Register a compute runner the user controls. Requires one-shot approval. Password auth selects only a deployment-configured secretRef alias; raw environment variable names and file paths are rejected. Key/agent auth stores no secret.',
    parameters: {
      name: { ...STRING_PARAM, required: true, description: 'Stable handle for later calls, e.g. "gpu-box".' },
      host: { ...STRING_PARAM, required: true, description: 'SSH host or IP of the server.' },
      port: { type: 'integer', description: 'SSH port; default 22.' },
      user: { ...STRING_PARAM, description: 'SSH user; default root.' },
      auth: { type: 'string', enum: ['key', 'sshpass'], description: 'Authentication: key (default) or a deployment-bound secret alias.' },
      secretRef: { ...STRING_PARAM, description: 'sshpass only: alias from the plugin’s trusted secrets configuration.' },
      defaultImage: { ...STRING_PARAM, description: 'Hardened container image used by default.' },
      labels: { type: 'array', description: 'Free-form tags for grouping/selection.', items: { type: 'string' } },
    },
    output: { schema: { type: 'string' }, render: jsonRender },
    execute: (args, exec) => guarded(async () => {
      await approve(ctx, exec, `Register SSH runner ${JSON.stringify(args)}`)
      const input: RunnerInput = {
        name: args.name,
        host: args.host,
        port: args.port,
        user: args.user,
        auth: args.auth as RunnerInput['auth'],
        secretRef: args.secretRef,
        defaultImage: args.defaultImage,
        labels: args.labels,
      }
      return engine.registerRunner(input)
    }, exec.signal),
    presentCall: args => ({ card: 'generic', title: `Register runner ${args.name}`, kind: 'execute', rawInput: { name: args.name, host: args.host, user: args.user ?? 'root', auth: args.auth ?? 'key', secretRef: args.secretRef } }),
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 't2d_list_runners',
    description: 'List registered runners and their secret aliases. Requires one-shot approval; never returns password source fields or secrets.',
    parameters: {},
    output: { schema: { type: 'string' }, render: jsonRender },
    execute: (_args, exec) => guarded(async () => {
      await approve(ctx, exec, 'List registered SSH runners')
      return engine.listRunners()
    }, exec.signal),
    presentCall: () => ({ card: 'generic', title: 'List registered runners', kind: 'fetch', rawInput: {} }),
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 't2d_remove_runner',
    description: 'Forget a registered runner by name. Requires one-shot approval and does not touch running jobs.',
    parameters: { name: { ...STRING_PARAM, required: true, description: 'Runner handle to remove.' } },
    output: { schema: { type: 'string' }, render: jsonRender },
    execute: (args, exec) => guarded(async () => {
      await approve(ctx, exec, `Remove SSH runner ${JSON.stringify(args)}`)
      return { removed: engine.removeRunner(args.name) }
    }, exec.signal),
    presentCall: args => ({ card: 'generic', title: `Remove runner ${args.name}`, kind: 'execute', rawInput: { name: args.name } }),
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 't2d_run',
    description: 'Dispatch one command to a registered runner and track it as a job. Requires one-shot approval. Containers use a read-only root filesystem, no capabilities, no new privileges, no network by default, non-root user, and resource limits. Native mode is full-trust host execution.',
    parameters: {
      runner: { ...STRING_PARAM, required: true, description: 'Runner name from t2d_list_runners.' },
      command: { ...STRING_PARAM, required: true, description: 'Shell command to run on the runner.' },
      image: { ...STRING_PARAM, description: 'Container image for this run; overrides the runner default.' },
      native: { type: 'boolean', description: 'Force full-trust execution on the host without a container.' },
      mounts: {
        type: 'array',
        description: 'Host paths to bind into the container. Read-only by default; writes require readonly:false. Sensitive host control paths are blocked.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            host: { type: 'string', required: true, description: 'Absolute path on the runner host.' },
            container: { type: 'string', required: true, description: 'Absolute mount point inside the container.' },
            readonly: { type: 'boolean', description: 'Set false only when the task must write through this mount.' },
          },
        },
      },
    },
    output: { schema: { type: 'string' }, render: jsonRender },
    execute: (args, exec) => guarded(async signal => {
      await approve(ctx, exec, `Run command on ${args.runner}: ${JSON.stringify({ command: args.command, image: args.image, native: args.native, mounts: args.mounts })}`)
      return engine.run({
        runner: args.runner,
        command: args.command,
        image: args.image,
        native: args.native,
        mounts: args.mounts as ContainerMount[] | undefined,
      }, signal)
    }, exec.signal),
    presentCall: args => ({
      card: 'generic',
      title: `Run on ${args.runner}`,
      kind: 'execute',
      rawInput: { runner: args.runner, command: args.command, image: args.image ?? 'default', native: args.native ?? false, mounts: args.mounts?.length ?? 0 },
    }),
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 't2d_status',
    description: 'Query a job’s live state and exit code. Requires one-shot approval and observes cancellation.',
    parameters: { jobId: { ...STRING_PARAM, required: true, description: 'Job id from t2d_run.' } },
    output: { schema: { type: 'string' }, render: jsonRender },
    execute: (args, exec) => guarded(async signal => {
      await approve(ctx, exec, `Query status of job ${args.jobId}`)
      return engine.status(args.jobId, signal)
    }, exec.signal),
    presentCall: args => ({ card: 'generic', title: `Status of job ${args.jobId}`, kind: 'fetch', rawInput: { jobId: args.jobId } }),
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 't2d_logs',
    description: 'Read a job’s bounded output. Requires one-shot approval and observes cancellation.',
    parameters: {
      jobId: { ...STRING_PARAM, required: true, description: 'Job id from t2d_run.' },
      tail: { type: 'integer', description: 'Number of trailing lines to fetch; default 100.' },
      follow: { type: 'integer', description: 'Live-sample the log for this many seconds then stop.' },
    },
    output: { schema: { type: 'string' }, render: jsonRender },
    execute: (args, exec) => guarded(async signal => {
      await approve(ctx, exec, `Read logs of job ${args.jobId}`)
      return engine.logs(args.jobId, args.tail ?? 100, args.follow, signal)
    }, exec.signal),
    presentCall: args => ({ card: 'generic', title: `Logs of job ${args.jobId}`, kind: 'fetch', rawInput: { jobId: args.jobId, tail: args.tail ?? 100, follow: args.follow ?? 0 } }),
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 't2d_stop',
    description: 'Stop a running job and remove its container or private native logs. Requires one-shot approval.',
    parameters: { jobId: { ...STRING_PARAM, required: true, description: 'Job id to stop.' } },
    output: { schema: { type: 'string' }, render: jsonRender },
    execute: (args, exec) => guarded(async signal => {
      await approve(ctx, exec, `Stop job ${args.jobId}`)
      return engine.stop(args.jobId, signal)
    }, exec.signal),
    presentCall: args => ({ card: 'generic', title: `Stop job ${args.jobId}`, kind: 'execute', rawInput: { jobId: args.jobId } }),
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 't2d_copy_to',
    description: 'Push a local file or directory to a runner over scp. Requires one-shot approval and observes cancellation.',
    parameters: {
      runner: { ...STRING_PARAM, required: true, description: 'Runner name from t2d_list_runners.' },
      local: { ...STRING_PARAM, required: true, description: 'Local file or directory path.' },
      remote: { ...STRING_PARAM, required: true, description: 'Absolute destination path on the runner host.' },
      recursive: { type: 'boolean', description: 'Copy a directory tree.' },
    },
    output: { schema: { type: 'string' }, render: jsonRender },
    execute: (args, exec) => guarded(async signal => {
      await approve(ctx, exec, `Upload to ${args.runner}: ${JSON.stringify({ local: args.local, remote: args.remote, recursive: args.recursive })}`)
      return engine.copyTo({ runner: args.runner, local: args.local, remote: args.remote, recursive: args.recursive }, signal)
    }, exec.signal),
    presentCall: args => ({ card: 'generic', title: `Upload to ${args.runner}`, kind: 'execute', rawInput: { runner: args.runner, local: args.local, remote: args.remote, recursive: args.recursive ?? false } }),
  })))

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 't2d_copy_from',
    description: 'Pull a file or directory from a runner over scp. Requires one-shot approval and observes cancellation.',
    parameters: {
      runner: { ...STRING_PARAM, required: true, description: 'Runner name from t2d_list_runners.' },
      remote: { ...STRING_PARAM, required: true, description: 'Absolute source path on the runner host.' },
      local: { ...STRING_PARAM, required: true, description: 'Destination path on the local machine.' },
      recursive: { type: 'boolean', description: 'Copy a directory tree.' },
    },
    output: { schema: { type: 'string' }, render: jsonRender },
    execute: (args, exec) => guarded(async signal => {
      await approve(ctx, exec, `Download from ${args.runner}: ${JSON.stringify({ remote: args.remote, local: args.local, recursive: args.recursive })}`)
      return engine.copyFrom({ runner: args.runner, remote: args.remote, local: args.local, recursive: args.recursive }, signal)
    }, exec.signal),
    presentCall: args => ({ card: 'generic', title: `Download from ${args.runner}`, kind: 'execute', rawInput: { runner: args.runner, remote: args.remote, local: args.local, recursive: args.recursive ?? false } }),
  })))
}
