import { ChildProcess } from 'node:child_process'
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { PipedProcessSpawner } from '@orca/process-host/process-spec'
import { afterEach, describe, expect, it } from 'vitest'
import {
  runSerializedForClaudeConfig,
  withClaudeGlobalConfigLock,
  withClaudeGlobalConfigLocks
} from '../../../claude/configuration/claude-global-config-lock'
import { nativeFileLockBinaryPath } from '../../../filesystem/native-file-lock-binary'
import {
  CLAUDE_PROFILE_CLEANUP_VERSION,
  claudeProfileMarkerPath,
  describeClaudeProfile,
  prepareClaudeProfileDirectory
} from '../claude-profile-paths'
import type { CleanupOptions } from './claude-profile-cleanup-tx'
import { parseStrictProfileJson } from './claude-profile-legacy-filter'
import { provisionClaudeAccountProfile } from './claude-profile-setup'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanups.splice(0).toReversed()) {
    fn()
  }
})

function makeRoot(prefix: string, localDisk = false): string {
  const base = localDisk && process.platform === 'linux' ? process.cwd() : tmpdir()
  const dir = mkdtempSync(join(base, prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

class FakeChild extends ChildProcess {
  override readonly stdin = new PassThrough()
  override readonly stdout = new PassThrough()
  override readonly stderr = new PassThrough()
  override readonly stdio: [PassThrough, PassThrough, PassThrough, null, null]
  constructor(private readonly onKill: () => void) {
    super()
    this.stdio = [this.stdin, this.stdout, this.stderr, null, null]
  }
  override kill(): boolean {
    this.onKill()
    return true
  }
}

function makeFakeSpawner(opts?: {
  onMove?: (from: string, to: string) => void | { ok: false; kind: string; code: string }
  busyLocks?: Set<string>
}) {
  const heldLocks = new Set<string>()
  let spawns = 0
  const spawn: PipedProcessSpawner = (spec) => {
    spawns += 1
    const [, lockPath = '', ...paths] = spec.args ?? []
    let closed = false
    const finish = (code: number | null) => {
      if (closed) {
        return
      }
      closed = true
      heldLocks.delete(lockPath)
      queueMicrotask(() => child.emit('close', code))
    }
    const child = new FakeChild(() => finish(null))
    const { stdin, stdout } = child
    if (opts?.busyLocks?.has(lockPath) || heldLocks.has(lockPath)) {
      queueMicrotask(() => finish(6))
      return child
    }
    heldLocks.add(lockPath)
    queueMicrotask(() => stdout.write('ready exclusive-move-v1\n'))
    let buf = ''
    stdin.on('end', () => finish(0))
    stdin.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (line === 'quit') {
          stdout.write('bye\n')
          finish(0)
          continue
        }
        const m = /^move (\d+) (\d+)$/.exec(line)
        if (!m) {
          stdout.write('err other EINVAL\n')
          continue
        }
        const [from, to] = [paths[Number(m[1])], paths[Number(m[2])]]
        const hook = opts?.onMove?.(from, to)
        if (hook && !hook.ok) {
          stdout.write(`err ${hook.kind} ${hook.code}\n`)
          continue
        }
        if (existsSync(to)) {
          stdout.write('err occupied EEXIST\n')
        } else if (!existsSync(from)) {
          stdout.write('err other ENOENT\n')
        } else {
          renameSync(from, to)
          stdout.write('ok\n')
        }
      }
    })
    return child
  }
  return { spawn, count: () => spawns }
}

function makeLegacyFixture(localDisk = false) {
  const root = makeRoot('orca-legacy-cleanup-', localDisk)
  const [dataRoot, userHome] = [join(root, 'data'), join(root, 'user')]
  const defaultHome = join(userHome, '.claude')
  const profile = describeClaudeProfile(dataRoot, 'acct-1', {
    runtime: 'host',
    executionHostId: 'local'
  })
  mkdirSync(defaultHome, { recursive: true })
  mkdirSync(profile.home, { recursive: true })
  writeFileSync(
    claudeProfileMarkerPath(profile),
    `${JSON.stringify({ version: 1, accountId: 'acct-1', runtime: 'host' })}\n`
  )
  const readJson = (p: string) => parseStrictProfileJson(readFileSync(p))
  const txDir = join(dirname(profile.home), '.cleanup-tx')
  return { root, dataRoot, userHome, defaultHome, profile, txDir, readJson }
}

function runSetup(
  fx: ReturnType<typeof makeLegacyFixture>,
  extra?: {
    cleanup?: CleanupOptions
    skipManagedHooks?: boolean
    resumeHooksOnly?: boolean
    installHooks?: Parameters<typeof provisionClaudeAccountProfile>[0]['installHooks']
  }
) {
  return provisionClaudeAccountProfile({
    dataRoot: fx.dataRoot,
    profile: fx.profile,
    userHome: fx.userHome,
    installHooks: extra?.installHooks ?? null,
    skipManagedHooks: extra?.skipManagedHooks,
    resumeHooksOnly: extra?.resumeHooksOnly,
    cleanup: extra?.cleanup
  })
}

describe('legacy Claude settings cleanup (PR 2A)', () => {
  it('strips copied personal auth/MCP secrets, preserves edits, deletes empty local, and never recreates {}', async () => {
    const fx = makeLegacyFixture()
    const fake = makeFakeSpawner()
    const personal = {
      theme: 'dark',
      apiKeyHelper: '/usr/local/bin/personal-key',
      env: {
        ANTHROPIC_API_KEY: 'sk-personal',
        ANTHROPIC_BASE_URL: 'https://proxy.example',
        FOO: 'shared'
      },
      mcpServers: {
        copied: { command: 'npx', args: ['a'], headers: { Authorization: 'Bearer secret' } },
        editedArgs: { command: 'npx', args: ['orig'] },
        editedSecret: { command: 'npx', headers: { Authorization: 'Bearer p' } }
      },
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo p' }] }] }
    }
    const account = {
      ...personal,
      anthropicBaseUrl: 'https://account-custom.example',
      env: { ...personal.env, ANTHROPIC_AUTH_TOKEN: 'acct-own-token' },
      mcpServers: {
        copied: personal.mcpServers.copied,
        editedArgs: { command: 'npx', args: ['custom'] },
        editedSecret: { command: 'npx', headers: { Authorization: 'Bearer acct' } }
      },
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo acct' }] }]
      }
    }
    const personalLocal = JSON.stringify({ env: { ANTHROPIC_API_KEY: 'sk-local-only' } })
    writeFileSync(join(fx.defaultHome, 'settings.json'), JSON.stringify(personal))
    writeFileSync(join(fx.profile.home, 'settings.json'), JSON.stringify(account))
    writeFileSync(join(fx.defaultHome, 'settings.local.json'), personalLocal)
    writeFileSync(join(fx.profile.home, 'settings.local.json'), personalLocal)

    const res = await runSetup(fx, { cleanup: { program: process.execPath, spawn: fake.spawn } })
    expect(res.outcome).toBe('prepared')
    expect(res.warnings).toEqual([])
    const cleaned = fx.readJson(join(fx.profile.home, 'settings.json'))
    expect(cleaned.apiKeyHelper).toBeUndefined()
    expect(cleaned.anthropicBaseUrl).toBe('https://account-custom.example')
    expect(cleaned.env).toEqual({ FOO: 'shared', ANTHROPIC_AUTH_TOKEN: 'acct-own-token' })
    expect(cleaned.mcpServers).toEqual({
      copied: { command: 'npx', args: ['a'] },
      editedArgs: { command: 'npx', args: ['custom'] },
      editedSecret: { command: 'npx', headers: { Authorization: 'Bearer acct' } }
    })
    expect(cleaned.hooks).toEqual(account.hooks)
    expect(existsSync(join(fx.profile.home, 'settings.local.json'))).toBe(false)
    expect(fx.readJson(claudeProfileMarkerPath(fx.profile)).cleanupVersion).toBe(
      CLAUDE_PROFILE_CLEANUP_VERSION
    )
    expect(existsSync(fx.txDir)).toBe(false)

    // Subsequent ordinary sync must NOT recreate empty {} settings.local.json or launch helper.
    const spawnsBefore = fake.count()
    const res2 = await runSetup(fx, { cleanup: { program: process.execPath, spawn: fake.spawn } })
    expect(res2.outcome).toBe('prepared')
    expect(res2.surfaces['settings.local.json']).toBe('unchanged')
    expect(existsSync(join(fx.profile.home, 'settings.local.json'))).toBe(false)
    expect(fake.count()).toBe(spawnsBefore)
  })

  it('preserves divergent settings.local.json and defers resumeHooksOnly until cleanup completes', async () => {
    const fx = makeLegacyFixture()
    const fake = makeFakeSpawner()
    const statusLine = {
      type: 'command',
      command: '/home/u/.orca/agent-hooks/claude-statusline.sh'
    }
    writeFileSync(
      join(fx.defaultHome, 'settings.json'),
      JSON.stringify({ statusLine, theme: 'dark' })
    )
    writeFileSync(
      join(fx.profile.home, 'settings.json'),
      JSON.stringify({ theme: 'dark', apiKeyHelper: '/bin/k' })
    )
    writeFileSync(
      join(fx.defaultHome, 'settings.local.json'),
      JSON.stringify({ env: { ANTHROPIC_API_KEY: 'sk-p' } })
    )
    writeFileSync(
      join(fx.profile.home, 'settings.local.json'),
      JSON.stringify({ env: { ANTHROPIC_API_KEY: 'sk-custom' } })
    )

    const refused = await runSetup(fx, { resumeHooksOnly: true })
    expect(refused.outcome).toBe('refused')
    expect(refused.warnings[0]?.code).toBe('locked')

    const deferred = await runSetup(fx, {
      skipManagedHooks: true,
      cleanup: { program: process.execPath, spawn: fake.spawn }
    })
    expect(deferred.outcome).toBe('prepared')
    expect(fx.readJson(join(fx.profile.home, 'settings.json')).statusLine).toBeUndefined()
    expect(fx.readJson(join(fx.profile.home, 'settings.local.json'))).toEqual({
      env: { ANTHROPIC_API_KEY: 'sk-custom' }
    })

    const resumed = await runSetup(fx, { resumeHooksOnly: true })
    expect(resumed.outcome).toBe('prepared')
    expect(fx.readJson(join(fx.profile.home, 'settings.json')).statusLine).toEqual(statusLine)
  })

  it('preserves downgrade-safe higher cleanupVersion, rejects malformed versions, and stamps firstSetup', async () => {
    const fx = makeLegacyFixture()
    const fake = makeFakeSpawner()
    const mPath = claudeProfileMarkerPath(fx.profile)
    const future = { version: 1, accountId: 'acct-1', runtime: 'host', cleanupVersion: 2 }
    writeFileSync(mPath, `${JSON.stringify(future)}\n`)
    const res = await runSetup(fx, { cleanup: { program: process.execPath, spawn: fake.spawn } })
    expect(res.outcome).toBe('prepared')
    expect(fake.count()).toBe(0)
    expect(fx.readJson(mPath)).toEqual(future)

    for (const bad of [0, -1, 1.5, '1']) {
      writeFileSync(mPath, `${JSON.stringify({ ...future, cleanupVersion: bad })}\n`)
      expect(() => prepareClaudeProfileDirectory(fx.dataRoot, fx.profile, fx.userHome)).toThrow(
        'cleanup version invalid'
      )
    }

    // New/recreated home stamps cleanupVersion: 1 even after a surface warning.
    rmSync(fx.profile.home, { recursive: true, force: true })
    writeFileSync(
      mPath,
      `${JSON.stringify({ version: 1, accountId: 'acct-1', runtime: 'host' })}\n`
    )
    writeFileSync(join(fx.defaultHome, 'settings.json'), '{bad json')
    const recreated = await runSetup(fx, {
      cleanup: { program: process.execPath, spawn: fake.spawn }
    })
    expect(recreated.outcome).toBe('prepared')
    expect(recreated.warnings.length).toBeGreaterThan(0)
    expect(fx.readJson(mPath).cleanupVersion).toBe(CLAUDE_PROFILE_CLEANUP_VERSION)
    expect(fake.count()).toBe(0)
  })

  it('rejects strict JSON hazards, unsafe symlinks/hardlinks/aliases, old draft pending, and transient source failure', async () => {
    expect(() => parseStrictProfileJson(Buffer.from('{"a":1,"a":2}'))).toThrow('Duplicate key')
    expect(() => parseStrictProfileJson(Buffer.from([0xff, 0xfe]))).toThrow('Invalid JSON')
    expect(() => parseStrictProfileJson(Buffer.from('{"n":9007199254740993}'))).toThrow('Lossy')
    expect(parseStrictProfileJson(Buffer.from('\uFEFF{"ok":true}'))).toEqual({ ok: true })

    // Hard link & source/target alias fail closed without deleting or stamping cleanupVersion.
    const fx = makeLegacyFixture()
    const fake = makeFakeSpawner()
    const src = join(fx.defaultHome, 'settings.json')
    const dst = join(fx.profile.home, 'settings.json')
    writeFileSync(src, JSON.stringify({ apiKeyHelper: '/bin/k' }))
    linkSync(src, dst)
    let hooksCalled = false
    const aliased = await runSetup(fx, {
      cleanup: { program: process.execPath, spawn: fake.spawn },
      installHooks: () => {
        hooksCalled = true
        return {
          agent: 'claude',
          state: 'installed',
          configPath: dst,
          managedHooksPresent: true,
          detail: null
        }
      }
    })
    expect(aliased.surfaces['settings.json']).toBe('failed')
    expect(aliased.surfaces.hooks).toBe('failed')
    expect(hooksCalled).toBe(false)
    expect(fx.readJson(claudeProfileMarkerPath(fx.profile)).cleanupVersion).toBeUndefined()

    // Old draft `.pending` blocks cleanup; completed old draft skips that surface.
    const fx2 = makeLegacyFixture()
    writeFileSync(join(dirname(fx2.profile.home), 'settings.json.provider-cleanup-v1.pending'), '')
    const pend = await runSetup(fx2, { cleanup: { program: process.execPath, spawn: fake.spawn } })
    expect(pend.warnings.some((w) => w.code === 'retained-conflict')).toBe(true)
    expect(fx2.readJson(claudeProfileMarkerPath(fx2.profile)).cleanupVersion).toBeUndefined()

    // Transient personal failure retires cleanup if user edits target before retry.
    const fx3 = makeLegacyFixture()
    writeFileSync(join(dirname(fx3.profile.home), 'settings-sync.json'), '{}\n')
    writeFileSync(join(fx3.defaultHome, 'settings.json'), '{bad')
    writeFileSync(
      join(fx3.profile.home, 'settings.json'),
      JSON.stringify({ apiKeyHelper: '/bin/k', theme: 'dark' })
    )
    const r1 = await runSetup(fx3, { cleanup: { program: process.execPath, spawn: fake.spawn } })
    expect(r1.surfaces['settings.json']).toBe('failed')
    writeFileSync(
      join(fx3.defaultHome, 'settings.json'),
      JSON.stringify({ apiKeyHelper: '/bin/k' })
    )
    writeFileSync(
      join(fx3.profile.home, 'settings.json'),
      JSON.stringify({ apiKeyHelper: '/bin/k', theme: 'light' })
    )
    const r2 = await runSetup(fx3, { cleanup: { program: process.execPath, spawn: fake.spawn } })
    expect(r2.outcome).toBe('prepared')
    expect(fx3.readJson(join(fx3.profile.home, 'settings.json'))).toEqual({
      apiKeyHelper: '/bin/k',
      theme: 'light'
    })
    expect(fx3.readJson(claudeProfileMarkerPath(fx3.profile)).cleanupVersion).toBe(1)

    // Symlink target rejected
    const fx4 = makeLegacyFixture()
    const real = join(fx4.root, 'real.json')
    writeFileSync(real, '{}')
    symlinkSync(real, join(fx4.profile.home, 'settings.json'))
    const r4 = await runSetup(fx4, { cleanup: { program: process.execPath, spawn: fake.spawn } })
    expect(r4.surfaces['settings.json']).toBe('failed')
    expect(lstatSync(join(fx4.profile.home, 'settings.json')).isSymbolicLink()).toBe(true)
  })

  it('rejects re-entrant Claude config lock deadlock and acquires primary strictly before legacy', async () => {
    const root = makeRoot('orca-lock-order-')
    const [primary, legacy] = [join(root, '.claude.json'), join(root, '.config.json')]
    writeFileSync(primary, '{}')
    writeFileSync(legacy, '{}')

    await expect(
      runSerializedForClaudeConfig(primary, () =>
        withClaudeGlobalConfigLock(primary, async () => 1)
      )
    ).rejects.toThrow('deadlock')

    const order: string[] = []
    const res = await withClaudeGlobalConfigLocks(primary, legacy, async () => {
      order.push('inside')
      await expect(runSerializedForClaudeConfig(primary, async () => 1)).rejects.toThrow('deadlock')
      await expect(runSerializedForClaudeConfig(legacy, async () => 1)).rejects.toThrow('deadlock')
      return 'ok'
    })
    expect(res).toBe('ok')
    expect(order).toEqual(['inside'])
    expect(await withClaudeGlobalConfigLocks(primary, primary, async () => 'same')).toBe('same')
  })

  it.each([
    'after-arm',
    'after-hold',
    'after-install',
    'after-commit',
    'after-sync-arm',
    'after-sync-hold',
    'after-sync-install',
    'after-delete-hold',
    'beforeMarker'
  ])('recovers idempotently after crash at %s', async (crashAt) => {
    const fx = makeLegacyFixture()
    const fake = makeFakeSpawner()
    const pJson = JSON.stringify({ theme: 'dark', apiKeyHelper: '/bin/k' })
    const pLocal = JSON.stringify({ env: { ANTHROPIC_API_KEY: 'sk-local' } })
    writeFileSync(join(fx.defaultHome, 'settings.json'), pJson)
    writeFileSync(join(fx.profile.home, 'settings.json'), pJson)
    writeFileSync(join(dirname(fx.profile.home), 'settings-sync.json'), '{}\n')
    writeFileSync(join(fx.defaultHome, 'settings.local.json'), pLocal)
    writeFileSync(join(fx.profile.home, 'settings.local.json'), pLocal)

    let crashed = false
    const crashOpts: CleanupOptions = {
      program: process.execPath,
      spawn: fake.spawn,
      onStep: (s) => {
        if (s === crashAt && !crashed) {
          crashed = true
          throw new Error(`boom:${s}`)
        }
      },
      beforeMarker: () => {
        if (crashAt === 'beforeMarker' && !crashed) {
          crashed = true
          throw new Error('boom:beforeMarker')
        }
      }
    }
    await (crashAt === 'beforeMarker'
      ? expect(runSetup(fx, { cleanup: crashOpts })).rejects.toThrow('boom:beforeMarker')
      : runSetup(fx, { cleanup: crashOpts }))
    expect(crashed).toBe(true)
    expect(fx.readJson(claudeProfileMarkerPath(fx.profile)).cleanupVersion).toBeUndefined()

    const recovered = await runSetup(fx, {
      cleanup: { program: process.execPath, spawn: fake.spawn }
    })
    expect(recovered.outcome).toBe('prepared')
    expect(recovered.warnings).toEqual([])
    expect(fx.readJson(join(fx.profile.home, 'settings.json'))).toEqual({ theme: 'dark' })
    expect(existsSync(join(fx.profile.home, 'settings.local.json'))).toBe(false)
    expect(fx.readJson(claudeProfileMarkerPath(fx.profile)).cleanupVersion).toBe(1)
    expect(existsSync(fx.txDir)).toBe(false)
  })

  it('retains modified held inode on conflict, rejects invalid tx.json, and handles competing install', async () => {
    // Closed POSIX open-fd hedge: if held file changed before retirement, preserve it & report conflict.
    const fx = makeLegacyFixture()
    const fake = makeFakeSpawner()
    const src = JSON.stringify({ theme: 'dark', apiKeyHelper: '/bin/k' })
    writeFileSync(join(fx.defaultHome, 'settings.json'), src)
    writeFileSync(join(fx.profile.home, 'settings.json'), src)
    const holdPath = join(fx.txDir, 's0-hold')
    const r = await runSetup(fx, {
      cleanup: {
        program: process.execPath,
        spawn: fake.spawn,
        onStep: (s) => {
          if (s === 'after-install') {
            writeFileSync(holdPath, '{"lateWrite":true}\n')
          }
        }
      }
    })
    expect(r.warnings.some((w) => w.code === 'retained-conflict')).toBe(true)
    expect(readFileSync(holdPath, 'utf8')).toBe('{"lateWrite":true}\n')
    expect(fx.readJson(claudeProfileMarkerPath(fx.profile)).cleanupVersion).toBeUndefined()

    // Invalid tx.json / wrong homeId fails closed.
    const fx2 = makeLegacyFixture()
    mkdirSync(fx2.txDir, { recursive: true })
    writeFileSync(join(fx2.txDir, 'tx.json'), JSON.stringify({ v: 1, home: '0:0', done: false }))
    const r2 = await runSetup(fx2, { cleanup: { program: process.execPath, spawn: fake.spawn } })
    expect(r2.warnings.some((w) => w.code === 'retained-conflict')).toBe(true)

    // Competing creator during hold-to-install gap preserves competing bytes as conflict.
    const fx3 = makeLegacyFixture()
    writeFileSync(join(fx3.defaultHome, 'settings.json'), src)
    writeFileSync(join(fx3.profile.home, 'settings.json'), src)
    const targetPath = join(fx3.profile.home, 'settings.json')
    const r3 = await runSetup(fx3, {
      cleanup: {
        program: process.execPath,
        spawn: fake.spawn,
        onStep: (s) => {
          if (s === 'after-hold') {
            writeFileSync(targetPath, '{"competing":true}\n')
          }
        }
      }
    })
    expect(r3.surfaces['settings.json']).toBe('failed')
    expect(fx3.readJson(targetPath)).toEqual({ competing: true })
  })

  it.runIf(process.env.ORCA_JOURNAL_NATIVE_LOCK_TEST === '1' && process.platform === 'linux')(
    'runs end-to-end cleanup and crash recovery on real native journal-file-lock binary',
    async () => {
      const program = await nativeFileLockBinaryPath()
      const fx = makeLegacyFixture(true)
      const pJson = JSON.stringify({ theme: 'dark', apiKeyHelper: '/bin/k' })
      const pLocal = JSON.stringify({ env: { ANTHROPIC_API_KEY: 'sk-local' } })
      writeFileSync(join(fx.defaultHome, 'settings.json'), pJson)
      writeFileSync(join(fx.profile.home, 'settings.json'), pJson)
      writeFileSync(join(fx.defaultHome, 'settings.local.json'), pLocal)
      writeFileSync(join(fx.profile.home, 'settings.local.json'), pLocal)

      let crashed = false
      await runSetup(fx, {
        cleanup: {
          program,
          onStep: (s) => {
            if (s === 'after-install' && !crashed) {
              crashed = true
              throw new Error('native-crash')
            }
          }
        }
      })
      expect(crashed).toBe(true)
      const res = await runSetup(fx, { cleanup: { program } })
      expect(res.outcome).toBe('prepared')
      expect(res.warnings).toEqual([])
      expect(fx.readJson(join(fx.profile.home, 'settings.json'))).toEqual({ theme: 'dark' })
      expect(existsSync(join(fx.profile.home, 'settings.local.json'))).toBe(false)
      expect(fx.readJson(claudeProfileMarkerPath(fx.profile)).cleanupVersion).toBe(1)
      expect(existsSync(fx.txDir)).toBe(false)
    }
  )
})
