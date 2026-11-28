/**
 * Deterministic offline smoke for the task-to-runner backend. No network, SSH, Docker, or credentials:
 * a fake SshClient answers composed commands, private temporary directories back the Store, and fixed
 * ids/clocks make job records stable.
 */
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  buildScpFromArgv, buildScpToArgv, buildSshArgv, buildSshPassArgv, composeContainerLogs,
  composeContainerStart, composeContainerStatus, composeContainerStop, composeNativeLogs, composeNativeStart, composeNativeStop,
  composeNativeStatus, createSshClient, shQuote, validateDockerOptions,
} from '../src/backend/ssh.ts'
import { normalizeRunner, normalizeSecretSources, resolvePassword, Store, validateRunnerSecret } from '../src/backend/registry.ts'
import { Task2DockerEngine } from '../src/backend/engine.ts'
import { Task2DockerError, type ExecResult, type SshClient, type SshTarget } from '../src/backend/types.ts'
import { SKILL_BODY } from '../src/skill.ts'
import { apply, Config, inject } from '../src/index.ts'

// --- shell quoting, command composition, and SSH argv -------------------------
assert.equal(shQuote("it's"), `'it'\\''s'`)
const cstart = composeContainerStart('t2d-abc', 'pytorch:2.4', 'python train.py')
assert.match(cstart, /^docker run -d --init --name 't2d-abc' --read-only --cap-drop=ALL --security-opt=no-new-privileges/)
assert.ok(cstart.includes("--network 'none' --pids-limit 256 --memory '2g' --cpus 2 --user '65534:65534'"))
assert.ok(cstart.includes("--tmpfs '/tmp:rw,noexec,nosuid,size=256m'"))
assert.ok(cstart.includes("--entrypoint bash 'pytorch:2.4' -lc 'python train.py'"))

const mounted = composeContainerStart('t2d-abc', 'pytorch:2.4', 'python /workspace/train.py', [
  { host: '/data/src', container: '/workspace' },
  { host: '/data/models', container: '/models', readonly: true },
  { host: '/data/out', container: '/out', readonly: false },
])
assert.ok(mounted.includes("-v '/data/src:/workspace:ro'"), 'mounts are read-only by default')
assert.ok(mounted.includes("-v '/data/models:/models:ro'"))
assert.ok(mounted.includes("-v '/data/out:/out'"), 'writes require an explicit readonly:false')
assert.ok(mounted.includes("realpath -m -- '/data/src'"))
assert.ok(mounted.includes('blocked mount host: $resolved'))
assert.match(composeContainerStatus('t2d-abc'), /docker inspect -f/)
assert.match(composeContainerStop('t2d-abc'), /Docker daemon unavailable/)
assert.match(composeNativeStop('4242', '/tmp/t2d-ABC123/output.log', '/tmp/t2d-ABC123/exit-code'), /Could not signal native job/)
assert.match(composeContainerLogs('t2d-abc', 80, 60), /^timeout -s INT 60 docker logs -f --tail 80 't2d-abc' 2>&1 \|\| true$/)
assert.equal(composeContainerLogs('t2d-abc', 80), "docker logs --tail 80 't2d-abc' 2>&1")

const nativeStart = composeNativeStart('sleep 100')
assert.ok(nativeStart.includes('umask 077'))
assert.ok(nativeStart.includes('mktemp -d /tmp/t2d-XXXXXX'))
assert.ok(nativeStart.includes('nohup setsid bash -c'))
assert.ok(nativeStart.includes('exit-code'))
assert.ok(nativeStart.includes("printf '%s|%s|%s\\n'"))
assert.match(composeNativeLogs('/tmp/t2d-ABC123/output.log', 20), /^tail -n 20 '\/tmp\/t2d-ABC123\/output\.log' 2>&1$/)
assert.match(composeNativeStatus('4242', '/tmp/t2d-ABC123/exit-code'), /kill -0 '4242'/)
assert.match(composeNativeStatus('4242', '/tmp/t2d-ABC123/exit-code'), /DONE\|\$code/)

assert.throws(() => validateDockerOptions({ network: 'none', pidsLimit: 256, memory: '2g', cpus: 2, user: 'root', tmpfsSize: '256m' }), /non-root/)
assert.throws(() => validateDockerOptions({ network: 'none', pidsLimit: 256, memory: '2g', cpus: 2, user: 'root:root', tmpfsSize: '256m' }), /non-root/)
assert.throws(() => validateDockerOptions({ network: 'none', pidsLimit: 256, memory: '2g', cpus: 2, user: '00', tmpfsSize: '256m' }), /non-root/)
assert.throws(() => validateDockerOptions({ network: 'none', pidsLimit: 0, memory: '2g', cpus: 2, user: '65534:65534', tmpfsSize: '256m' }), /pidsLimit/)

const target: SshTarget = { host: '203.0.113.10', port: 2200, user: 'root', auth: 'key' }
const keyArgv = buildSshArgv(target, 'ls')
assert.ok(keyArgv.includes('-p') && keyArgv.includes('2200'))
assert.ok(keyArgv.includes('root@203.0.113.10'))
assert.ok(keyArgv.includes('BatchMode=yes'))
assert.ok(keyArgv.includes('StrictHostKeyChecking=yes'))
assert.ok(keyArgv.includes('--'))
assert.equal(keyArgv.at(-1), 'ls')
assert.ok(buildSshArgv(target, 'ls', 'accept-new').includes('StrictHostKeyChecking=accept-new'))
const pwArgv = buildSshPassArgv(target, 'ls', '/tmp/pw')
assert.deepEqual(pwArgv.slice(0, 3), ['-f', '/tmp/pw', 'ssh'])
assert.ok(!pwArgv.includes('BatchMode=yes'))
assert.ok(pwArgv.includes('StrictHostKeyChecking=yes'))
assert.ok(pwArgv.includes('--'))

const scpTo = buildScpToArgv(target, './src', '/data/src', true)
assert.ok(scpTo.includes('-P') && scpTo.includes('2200'))
assert.ok(scpTo.includes('-r'))
assert.ok(scpTo.includes('--'))
assert.equal(scpTo.at(-2), resolve('./src'))
assert.equal(scpTo.at(-1), 'root@203.0.113.10:/data/src')
const scpFrom = buildScpFromArgv(target, '/data/out', './out', false)
assert.ok(!scpFrom.includes('-r'))
assert.ok(scpFrom.includes('--'))
assert.equal(scpFrom.at(-2), 'root@203.0.113.10:/data/out')
assert.equal(scpFrom.at(-1), resolve('./out'))
assert.equal(buildScpToArgv(target, 'foo:bar', '/data/src', false).at(-2), resolve('foo:bar'))
assert.ok(buildScpToArgv({ ...target, host: '2001:db8::1' }, './src', '/data/src', false).at(-1).startsWith('root@[2001:db8::1]:'))

// --- runner validation and deployment-bound secrets ---------------------------
const norm = normalizeRunner({ name: ' gpu1 ', host: ' 10.0.0.5 ' })
assert.equal(norm.name, 'gpu1')
assert.equal(norm.host, '10.0.0.5')
assert.equal(norm.port, 22)
assert.equal(norm.user, 'root')
assert.equal(norm.auth, 'key')
assert.throws(() => normalizeRunner({ name: '', host: 'x' }), /Runner name/)
assert.throws(() => normalizeRunner({ name: '__proto__', host: 'x' }), /Runner name/)
assert.throws(() => normalizeRunner({ name: 'a', host: '-oProxyCommand=evil' }), /hostname or IP/)
assert.throws(() => normalizeRunner({ name: 'a', host: 'x', user: '-oProxyCommand=evil' }), /SSH user/)
assert.throws(() => normalizeRunner({ name: 'a', host: 'x', port: 0 }), /SSH port/)
assert.throws(() => normalizeRunner({ name: 'a', host: 'x', auth: 'sshpass' }), /secretRef/)
assert.throws(() => normalizeSecretSources({ bad: { env: 'A', file: '/tmp/a', hosts: ['x'] } }), /exactly one/)
assert.throws(() => normalizeSecretSources({ bad: { env: 'A', hosts: [] } }), /at least one allowed SSH host/)
assert.throws(() => normalizeSecretSources(JSON.parse('{"__proto__":{"env":"A","hosts":["x"]}}') as Record<string, { env: string; hosts: string[] }>), /Secret alias/)

const secrets = normalizeSecretSources({ prod: { env: 'MY_PW', hosts: ['10.0.0.9'] } })
const pwRunner = normalizeRunner({ name: 'a', host: '10.0.0.9', auth: 'sshpass', secretRef: 'prod' })
assert.equal(resolvePassword(pwRunner, secrets, { MY_PW: 'hunter2' }), 'hunter2')
assert.throws(() => resolvePassword(pwRunner, secrets, {}), /empty right now/)
assert.throws(() => validateRunnerSecret({ ...pwRunner, host: '10.0.0.10' }, secrets), /not allowed/)
assert.throws(() => validateRunnerSecret(normalizeRunner({ name: 'b', host: '10.0.0.9', auth: 'sshpass', secretRef: 'missing' }), secrets), /unknown secret alias/)

const pwDir = mkdtempSync(join(tmpdir(), 't2d-smoke-pw-'))
const pwFilePath = join(pwDir, 'pw')
writeFileSync(pwFilePath, 'secret\n', { mode: 0o600 })
try {
  const fileSecrets = normalizeSecretSources({ file: { file: pwFilePath, hosts: ['x'] } })
  const fileRunner = normalizeRunner({ name: 'b', host: 'x', auth: 'sshpass', secretRef: 'file' })
  assert.equal(resolvePassword(fileRunner, fileSecrets), 'secret')
  if (process.platform !== 'win32') {
    chmodSync(pwFilePath, 0o644)
    assert.throws(() => resolvePassword(fileRunner, fileSecrets), /chmod 600/)
  }
} finally {
  rmSync(pwDir, { recursive: true, force: true })
}

// --- fake SSH client driving the engine --------------------------------------
function makeFake() {
  const calls: Array<{ target: SshTarget; command: string; signal?: AbortSignal }> = []
  const transfers: Array<{ dir: 'to' | 'from'; target: SshTarget; local: string; remote: string; recursive: boolean; signal?: AbortSignal }> = []
  let next: ExecResult = { ok: true, exitCode: 0, stdout: '', stderr: '' }
  let onRun: (() => void) | undefined
  const ssh: SshClient = {
    async run(t, c, signal) { calls.push({ target: t, command: c, ...(signal !== undefined ? { signal } : {}) }); onRun?.(); return next },
    async copyTo(t, local, remote, recursive, signal) { transfers.push({ dir: 'to', target: t, local, remote, recursive, ...(signal !== undefined ? { signal } : {}) }); return next },
    async copyFrom(t, remote, local, recursive, signal) { transfers.push({ dir: 'from', target: t, local, remote, recursive, ...(signal !== undefined ? { signal } : {}) }); return next },
  }
  return { ssh, calls, transfers, setNext: (r: Partial<ExecResult>) => { next = { ok: true, exitCode: 0, stdout: '', stderr: '', ...r } }, setOnRun: (fn: (() => void) | undefined) => { onRun = fn } }
}

const stateDir = mkdtempSync(join(tmpdir(), 't2d-smoke-'))
const legacyDir = mkdtempSync(join(tmpdir(), 't2d-legacy-'))
try {
  const fake = makeFake()
  let counter = 0
  const engine = new Task2DockerEngine(new Store(stateDir), fake.ssh, {
    idFactory: () => String(++counter).padStart(3, '0'),
    now: () => '2026-11-08T00:00:00.000Z',
  })

  engine.registerRunner({ name: 'gpu1', host: '10.0.0.5', defaultImage: 'pytorch:2.4' })
  engine.registerRunner({ name: 'plain', host: '10.0.0.6' })
  assert.deepEqual(engine.listRunners().map(r => r.name).sort(), ['gpu1', 'plain'])
  if (process.platform !== 'win32') {
    assert.equal(statSync(stateDir).mode & 0o777, 0o700)
    assert.equal(statSync(join(stateDir, 'runners.json')).mode & 0o777, 0o600)
    assert.equal(readdirSync(stateDir).some(name => name.endsWith('.tmp')), false)
  }

  fake.setNext({ ok: true, exitCode: 0, stdout: 'containerid123\n', stderr: '' })
  const job = await engine.run({ runner: 'gpu1', command: 'python train.py' })
  assert.equal(job.mode, 'container')
  assert.equal(job.state, 'RUNNING')
  assert.ok(job.handle.kind === 'container' && job.handle.container === 't2d-001')
  assert.equal(job.request.includes('python train.py'), false, 'raw commands are not persisted')
  assert.match(fake.calls.at(-1)!.command, /^docker run -d --init --name 't2d-001'/)
  assert.ok(fake.calls.at(-1)!.command.includes('--read-only --cap-drop=ALL'))

  await assert.rejects(() => engine.run({ runner: 'gpu1', command: 'x', image: '-evil' }), /Container image/)
  await assert.rejects(() => engine.run({ runner: 'gpu1', command: 'x', mounts: [{ host: '/var/run/docker.sock', container: '/sock' }] }), /blocked/)
  await assert.rejects(() => engine.run({ runner: 'gpu1', command: 'x', mounts: [{ host: '/run/./docker.sock', container: '/sock' }] }), /blocked/)
  await assert.rejects(() => engine.run({ runner: 'gpu1', command: 'x', mounts: [{ host: '/data/../etc', container: '/x' }] }), /parent traversal/)
  await assert.rejects(() => engine.copyTo({ runner: 'gpu1', local: './src', remote: '/data/x;id' }), /Remote copy path/)

  const aborted = new AbortController()
  aborted.abort()
  const callsBeforeAbort = fake.calls.length
  await assert.rejects(() => engine.run({ runner: 'gpu1', command: 'x' }, aborted.signal), /abort/i)
  assert.equal(fake.calls.length, callsBeforeAbort, 'an aborted call never reaches SSH')

  fake.setNext({ stdout: '  4242|/tmp/t2d-ABC123/output.log|/tmp/t2d-ABC123/exit-code\n' })
  const native = await engine.run({ runner: 'plain', command: 'sleep 100' })
  assert.equal(native.mode, 'native')
  assert.deepEqual(native.handle, { kind: 'native', pid: '4242', log: '/tmp/t2d-ABC123/output.log', exitFile: '/tmp/t2d-ABC123/exit-code' })
  assert.equal(native.request.includes('sleep 100'), false)

  fake.setNext({ ok: true, stdout: 'cid\n' })
  const mountedJob = await engine.run({
    runner: 'gpu1', command: 'python /workspace/train.py',
    mounts: [{ host: '/data/src', container: '/workspace', readonly: true }],
  })
  assert.equal(mountedJob.mode, 'container')
  assert.ok(fake.calls.at(-1)!.command.includes("-v '/data/src:/workspace:ro'"))
  await assert.rejects(() => engine.run({ runner: 'plain', command: 'x', native: true, mounts: [{ host: '/a', container: '/b' }] }), /mounts need a container/)

  fake.setNext({ stdout: 'running|-1' })
  assert.equal((await engine.status('001')).state, 'RUNNING')
  fake.setNext({ stdout: 'exited|0' })
  assert.equal((await engine.status('001')).state, 'SUCCEEDED')
  assert.equal((await engine.status('001')).exitCode, 0)
  fake.setNext({ stdout: 'exited|1' })
  assert.equal((await engine.status('001')).state, 'FAILED')
  fake.setNext({ stdout: 'MISSING|-1' })
  assert.equal((await engine.status('001')).state, 'UNKNOWN')
  fake.setNext({ stdout: 'RUNNING|-1' })
  assert.equal((await engine.status('002')).state, 'RUNNING')
  fake.setNext({ stdout: 'DONE|0' })
  assert.equal((await engine.status('002')).state, 'SUCCEEDED')
  fake.setNext({ stdout: 'DONE|7' })
  assert.equal((await engine.status('002')).state, 'FAILED')
  assert.equal((await engine.status('002')).exitCode, 7)
  fake.setNext({ stdout: 'UNKNOWN|-1' })
  assert.equal((await engine.status('002')).state, 'UNKNOWN')

  fake.setNext({ stdout: 'epoch 3 loss 0.1\n' })
  assert.equal((await engine.logs('001', 50)).output, 'epoch 3 loss 0.1\n')
  assert.match(fake.calls.at(-1)!.command, /docker logs --tail 50 't2d-001'/)
  await engine.logs('001', 80, 30)
  assert.match(fake.calls.at(-1)!.command, /^timeout -s INT 30 docker logs -f --tail 80/)
  fake.setNext({ stdout: 'STOPPED\n' })
  assert.equal((await engine.stop('001')).state, 'STOPPED')
  fake.setNext({ ok: false, exitCode: 1, stderr: 'Docker daemon unavailable\n' })
  await assert.rejects(() => engine.stop('003'), /Docker daemon unavailable/)

  fake.setNext({ ok: true, exitCode: 0, stdout: '', stderr: '' })
  const up = await engine.copyTo({ runner: 'gpu1', local: './src', remote: '/data/src', recursive: true })
  assert.deepEqual(up, { runner: 'gpu1', local: './src', remote: '/data/src' })
  assert.equal(fake.transfers.at(-1)!.dir, 'to')
  assert.equal(fake.transfers.at(-1)!.recursive, true)
  await engine.copyFrom({ runner: 'gpu1', remote: '/data/out', local: './out' })
  assert.equal(fake.transfers.at(-1)!.dir, 'from')
  fake.setNext({ ok: false, exitCode: 1, stderr: 'No such file\n' })
  await assert.rejects(() => engine.copyTo({ runner: 'gpu1', local: './nope', remote: '/x' }), /No such file/)

  const reopened = new Task2DockerEngine(new Store(stateDir), fake.ssh, { idFactory: () => 'zzz', now: () => 'x' })
  assert.equal(reopened.listRunners().map(r => r.name).sort().join(','), 'gpu1,plain')
  assert.ok(reopened.listRunners().find(r => r.name === 'gpu1')?.defaultImage)

  const cancelDir = mkdtempSync(join(tmpdir(), 't2d-cancel-'))
  try {
    const cancelFake = makeFake()
    const cancelEngine = new Task2DockerEngine(new Store(cancelDir), cancelFake.ssh, { idFactory: () => 'cancel-1', now: () => 'x' })
    cancelEngine.registerRunner({ name: 'gpu', host: '10.0.0.5', defaultImage: 'pytorch:2.4' })
    const controller = new AbortController()
    cancelFake.setOnRun(() => { controller.abort() })
    cancelFake.setNext({ stdout: 'cid\n' })
    await assert.rejects(() => cancelEngine.run({ runner: 'gpu', command: 'x' }, controller.signal), /Job cancel-1 started.*was saved.*cancelled/)
    assert.equal(new Store(cancelDir).getJob('cancel-1').state, 'RUNNING')
  } finally {
    rmSync(cancelDir, { recursive: true, force: true })
  }

  const failDir = mkdtempSync(join(tmpdir(), 't2d-ledger-fail-'))
  try {
    const failFake = makeFake()
    const failEngine = new Task2DockerEngine(new Store(failDir), failFake.ssh, { idFactory: () => 'fail-1', now: () => 'x' })
    failEngine.registerRunner({ name: 'gpu', host: '10.0.0.5', defaultImage: 'pytorch:2.4' })
    writeFileSync(join(failDir, 'jobs.json'), '{broken')
    failFake.setNext({ stdout: 'cid\n' })
    await assert.rejects(() => failEngine.run({ runner: 'gpu', command: 'x' }), /could not be saved locally.*Remote cleanup was requested/)
    assert.match(failFake.calls.at(-1)!.command, /docker rm -f 't2d-fail-1'/)
  } finally {
    rmSync(failDir, { recursive: true, force: true })
  }

  await assert.rejects(() => engine.run({ runner: 'missing', command: 'x' }), /No runner named "missing"/)
  await assert.rejects(() => engine.run({ runner: 'gpu1', command: '   ' }), /non-empty command/)
  fake.setNext({ ok: false, exitCode: 125, stderr: 'docker: command not found\n' })
  await assert.rejects(() => engine.run({ runner: 'gpu1', command: 'echo hi' }), /command not found/)

  const withSecret = new Task2DockerEngine(new Store(stateDir), fake.ssh, { idFactory: () => 's1', now: () => 'x', secrets })
  withSecret.registerRunner({ name: 'sec', host: '10.0.0.9', auth: 'sshpass', secretRef: 'prod' })
  const previous = process.env['MY_PW']
  process.env['MY_PW'] = 'topsecret'
  try {
    fake.setNext({ ok: true, stdout: '999|/tmp/t2d-ABC123/output.log|/tmp/t2d-ABC123/exit-code', stderr: '' })
    await withSecret.run({ runner: 'sec', command: 'whoami', native: true })
    assert.equal(fake.calls.at(-1)!.target.password, 'topsecret')
    assert.equal(fake.calls.at(-1)!.target.auth, 'sshpass')
    assert.equal(JSON.stringify(withSecret.listRunners()).includes('topsecret'), false)
    delete process.env['MY_PW']
    await assert.rejects(() => withSecret.run({ runner: 'sec', command: 'whoami', native: true }), /MY_PW, which is empty/)
  } finally {
    if (previous === undefined) delete process.env['MY_PW']
    else process.env['MY_PW'] = previous
  }

  writeFileSync(join(legacyDir, 'runners.json'), JSON.stringify({ old: { name: 'old', host: 'x', port: 22, user: 'root', auth: 'sshpass', passwordEnv: 'OLD_PW', labels: [] } }))
  assert.throws(() => new Store(legacyDir).runners(), /removed passwordEnv\/passwordFile format/)
} finally {
  rmSync(stateDir, { recursive: true, force: true })
  rmSync(legacyDir, { recursive: true, force: true })
}

// A pre-aborted signal prevents the production SSH client from spawning anything.
let spawnCount = 0
const client = createSshClient(1000, async () => {
  spawnCount++
  return { ok: true, exitCode: 0, stdout: '', stderr: '' }
})
const preAborted = new AbortController()
preAborted.abort()
await assert.rejects(() => client.run(target, 'ls', preAborted.signal), /abort/i)
assert.equal(spawnCount, 0)

let passwordFile = ''
let passwordContents = ''
const passwordClient = createSshClient(1000, async (_bin, argv) => {
  passwordFile = argv[1] ?? ''
  passwordContents = readFileSync(passwordFile, 'utf8')
  return { ok: true, exitCode: 0, stdout: '', stderr: '' }
})
await passwordClient.run({ ...target, auth: 'sshpass', password: 'temporary-secret' }, 'ls')
assert.equal(passwordContents, 'temporary-secret')
assert.equal(existsSync(passwordFile), false, 'the ephemeral password file is removed after spawn settles')

// --- plugin approval wiring and skill boot safety -----------------------------
assert.ok(inject.includes('approval'), 'the plugin requires the approval service')
const defaults = Config({})
assert.equal(defaults.sshHostKeyPolicy, 'strict')
assert.equal(defaults.docker.network, 'none')
assert.equal(defaults.docker.user, '65534:65534')

interface CapturedTool {
  name: string
  execute: (args: unknown, exec: unknown) => Promise<string>
}

const approvalDir = mkdtempSync(join(tmpdir(), 't2d-approval-'))
try {
  const tools = new Map<string, CapturedTool>()
  const requests: Array<{ toolName: string }> = []
  let outcome: 'allowed-once' | 'rejected' = 'allowed-once'
  const ctx = {
    effect: (fn: () => unknown) => fn(),
    skills: { register: () => () => {} },
    tools: { register: (tool: CapturedTool) => { tools.set(tool.name, tool); return () => {} } },
    approval: { request: async (request: { toolName: string }) => { requests.push(request); return outcome } },
  }
  const config = {
    stateDir: approvalDir,
    sshTimeoutSec: 60,
    sshHostKeyPolicy: 'strict' as const,
    secrets: {},
    docker: { network: 'none' as const, pidsLimit: 256, memory: '2g', cpus: 2, user: '65534:65534', tmpfsSize: '256m' },
    runners: [],
  }
  await Reflect.apply(apply, undefined, [ctx, config])
  assert.equal(tools.size, 9)
  const list = tools.get('t2d_list_runners')
  const run = tools.get('t2d_run')
  assert.ok(list && run)
  const exec = { name: 't2d_list_runners', callId: 'call-1', agent: {}, signal: new AbortController().signal }
  const allowed = JSON.parse(await Reflect.apply(list.execute, undefined, [{}, exec])) as { ok: boolean }
  assert.equal(allowed.ok, true)
  assert.equal(requests.at(-1)?.toolName, 't2d_list_runners')

  outcome = 'rejected'
  const denied = JSON.parse(await Reflect.apply(run.execute, undefined, [{ runner: 'missing', command: 'x' }, { ...exec, name: 't2d_run' }])) as { ok: boolean; error: string }
  assert.equal(denied.ok, false)
  assert.match(denied.error, /not approved/)

  const cancelledController = new AbortController()
  cancelledController.abort()
  const cancelledExec = { ...exec, signal: cancelledController.signal }
  const requestCount = requests.length
  const cancelled = JSON.parse(await Reflect.apply(list.execute, undefined, [{}, cancelledExec])) as { ok: boolean }
  assert.equal(cancelled.ok, false)
  assert.equal(requests.length, requestCount, 'a pre-cancelled call never asks for approval')
} finally {
  rmSync(approvalDir, { recursive: true, force: true })
}
assert.ok(!SKILL_BODY.includes('`'), 'SKILL_BODY must not contain raw backticks')
for (const tool of ['t2d_register_runner', 't2d_list_runners', 't2d_run', 't2d_status', 't2d_logs', 't2d_stop', 't2d_remove_runner', 't2d_copy_to', 't2d_copy_from']) {
  assert.ok(SKILL_BODY.includes(tool), `skill body walks through ${tool}`)
}
assert.ok(SKILL_BODY.includes('secretRef') && SKILL_BODY.includes('approval'))
assert.ok(!SKILL_BODY.includes('OpenBayes') && !SKILL_BODY.includes('HyperAI'))
const indexSource = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
assert.ok(!indexSource.includes('passwordEnv') && !indexSource.includes('passwordFile'), 'model-facing tool source cannot accept raw password pointers')
assert.ok(new Task2DockerError('x').actionable)
console.log('smoke: all task2docker security assertions passed')
