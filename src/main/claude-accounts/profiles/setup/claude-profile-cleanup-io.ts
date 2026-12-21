import { createHash, randomBytes } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import * as fsp from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { PipedProcessSpawner } from '@orca/process-host/process-spec'
import { isDefinitiveAbsence } from '../../../../shared/errors/definitive-filesystem-absence'
import { readNodeFileWithinLimit } from '../../../../shared/file-content/node-bounded-file-reader'
import * as ex from '../../../filesystem/exclusive-move-helper'
import { ClaudeProfileSurfaceError } from '../claude-profile-report'
import type { LegacySurface } from './claude-profile-legacy-filter'

const MAX_BYTES = 4 * 1024 * 1024
export const SURFACES: readonly LegacySurface[] = ['settings.json', 'settings.local.json']
export type ActiveOp = {
  s: LegacySurface
  k: 'replace' | 'delete' | 'sync-only'
  step: 'target' | 'sync'
  ph: 'armed' | 'disarming' | 'committed'
  expT: string
  expS: string
  st?: string
  sync: Record<string, unknown>
}
export type TxRecord = {
  v: 1
  home: string
  done: boolean
  base: Record<LegacySurface, string>
  surf: Record<LegacySurface, 'pending' | 'done' | 'conflict'>
  op: ActiveOp | null
}

const SNAP_RE = /^(absent|unestablished|\d+:\d+:\d+:[a-f0-9]{64})$/
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const isReg = (s: BigIntStats) => s.isFile() && !s.isSymbolicLink() && s.nlink === 1n
const meta = (s: BigIntStats) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
const matchStr = (v: unknown, re: RegExp) => typeof v === 'string' && re.test(v)
const absentNull = (e: unknown) => (isDefinitiveAbsence(e) ? null : Promise.reject(e))
const statNull = (p: string) => fsp.lstat(p, { bigint: true }).catch(absentNull)

export const isPresent = (s: string) => s !== 'absent' && s !== 'unestablished'
export const surfErr = (c: ClaudeProfileSurfaceError['code'], m: string) =>
  new ClaudeProfileSurfaceError(c, m)
export const snapsEqual = (a: string, b: string) => a !== 'unestablished' && a === b

export async function retireCompletedCleanupTx(home: string) {
  const d = join(dirname(home), '.cleanup-tx')
  await Promise.all(['tx.json', 'tx.lock'].map((n) => fsp.unlink(join(d, n)).catch(() => {})))
  await fsp.rmdir(d).catch(() => {})
}
export function slotsFor(home: string, dir: string, s: LegacySurface) {
  const p = s === 'settings.json' ? 's0' : 's1'
  const y = join(dirname(home), s.replace('.json', '-sync.json'))
  const at = (n: string) => join(dir, `${p}-${n}`)
  return [join(home, s), at('stage'), at('hold'), y, at('sync-stage'), at('sync-hold')] as const
}
export async function assertRealDir(dir: string) {
  const st = await fsp.lstat(dir, { bigint: true })
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw surfErr('retained-conflict', 'Not a real directory')
  }
  return `${st.dev}:${st.ino}`
}
export async function openCleanupSession(
  home: string,
  opts?: { program?: string; spawn?: PipedProcessSpawner }
) {
  const dir = join(dirname(home), '.cleanup-tx')
  const lockPath = join(dir, 'tx.lock')
  const okE = (e: unknown) =>
    typeof e === 'object' && e !== null && 'code' in e && e.code === 'EEXIST'
      ? undefined
      : Promise.reject(e)
  try {
    await Promise.all([assertRealDir(dirname(home)), assertRealDir(home)])
    await fsp.mkdir(dir, { mode: 0o700 }).catch(okE)
    await assertRealDir(dir)
    await (process.platform !== 'win32' && fsp.chmod(dir, 0o700))
    await fsp.open(lockPath, 'wx', 0o600).then((fh) => fh.close(), okE)
    if (!isReg(await fsp.lstat(lockPath, { bigint: true }))) {
      throw surfErr('retained-conflict', 'Unsafe lock file')
    }
    const paths = SURFACES.flatMap((s) => [...slotsFor(home, dir, s)])
    const session = await ex.openExclusiveMoveSession({ lockPath, paths, ...opts })
    return { dir, txPath: join(dir, 'tx.json'), session }
  } catch (e) {
    if (e instanceof ClaudeProfileSurfaceError) {
      throw e
    }
    const ek = e instanceof ex.ExclusiveMoveSessionError ? e.kind : ''
    const c = ek === 'busy' ? 'locked' : ek === 'unsupported' ? 'cross-filesystem' : 'failed'
    throw surfErr(c, e instanceof Error ? e.message : String(e))
  }
}
export async function readVerifiedFile(p: string, max = MAX_BYTES) {
  await assertRealDir(dirname(p))
  const st = await statNull(p).catch(() => {
    throw surfErr('unreadable', `Stat failed: ${basename(p)}`)
  })
  if (!st) {
    return { snap: 'absent' }
  }
  if (!isReg(st) || !(await fsp.readdir(dirname(p))).includes(basename(p))) {
    throw surfErr('retained-conflict', `Unsafe file: ${basename(p)}`)
  }
  const { buffer } = await readNodeFileWithinLimit(p, max, { regularFileOnly: true })
  const a = await fsp.lstat(p, { bigint: true })
  if (!isReg(a) || meta(a) !== meta(st) || BigInt(buffer.length) !== st.size) {
    throw surfErr('locked', `Changed during read: ${basename(p)}`)
  }
  return { raw: buffer, snap: `${st.dev}:${st.ino}:${buffer.length}:${sha(buffer)}` }
}
export async function verifySlot(p: string, exp: string) {
  if (!isPresent(exp)) {
    const abs = exp === 'absent' && (await statNull(p).catch(() => 'err')) === null
    return abs ? 'match' : 'mismatch'
  }
  const chk = (r: { snap: string }) =>
    r.snap === 'absent' ? 'absent' : r.snap === exp ? 'match' : 'mismatch'
  return readVerifiedFile(p, Number(exp.split(':')[2])).then(chk, () => 'mismatch')
}
export async function assertNoSourceAlias(src: string, target: string) {
  const st = isPresent(target) ? await fsp.stat(src, { bigint: true }).catch(absentNull) : null
  if (st && target.startsWith(`${st.dev}:${st.ino}:`)) {
    throw surfErr('retained-conflict', 'Source and target alias')
  }
}
export async function writeExclusiveFile(p: string, data: Buffer) {
  if (data.length > MAX_BYTES) {
    throw surfErr('unreadable', 'Staged settings exceed limit')
  }
  const fh = await fsp.open(p, 'wx', 0o600)
  try {
    await fh.writeFile(data)
    await fh.sync()
    const st = await fh.stat({ bigint: true })
    return `${st.dev}:${st.ino}:${data.length}:${sha(data)}`
  } finally {
    await fh.close()
  }
}
export async function writePrivateJsonAtomic(p: string, value: unknown) {
  const tmp = `${p}.${randomBytes(6).toString('hex')}.tmp`
  await writeExclusiveFile(tmp, Buffer.from(`${JSON.stringify(value)}\n`, 'utf8'))
  try {
    await (process.platform !== 'win32' && fsp.chmod(tmp, 0o600))
    await fsp.rename(tmp, p)
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {})
    throw e
  }
}
export function parseTxRecord(raw: unknown, homeId: string): TxRecord | null {
  if (!isObj(raw) || raw.v !== 1 || raw.home !== homeId || typeof raw.done !== 'boolean') {
    return null
  }
  const { base, surf, op } = raw
  const okS = (s: LegacySurface) =>
    isObj(base) &&
    isObj(surf) &&
    matchStr(base[s], SNAP_RE) &&
    matchStr(surf[s], /^(pending|done|conflict)$/)
  const checks: [unknown, RegExp][] = isObj(op)
    ? [
        [op.s, /^settings(\.local)?\.json$/],
        [op.step, /^(target|sync)$/],
        [op.ph, /^(armed|disarming|committed)$/],
        [op.expT, SNAP_RE],
        [op.expS, SNAP_RE]
      ]
    : []
  const okO =
    op === null || (isObj(op) && isObj(op.sync) && checks.every(([v, re]) => matchStr(v, re)))
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: validated above.
  return SURFACES.every(okS) && okO ? (raw as TxRecord) : null
}
export async function inspectOldDraft(home: string, s: LegacySurface) {
  const b = join(dirname(home), `${s}.provider-cleanup-v1`)
  const pend = await statNull(`${b}.pending`).then(Boolean, () => true)
  const st = pend ? null : await statNull(b).catch(() => 'bad' as const)
  return pend ? 'pending' : !st ? 'none' : st !== 'bad' && isReg(st) ? 'done' : 'pending'
}
export async function restoreHold(session: ex.ExclusiveMoveSession, hold: string, target: string) {
  const st = await statNull(hold).catch(() => 'bad' as const)
  return st === null || (st !== 'bad' && isReg(st) && (await session.move(hold, target)).ok)
}
export async function retireHold(hold: string, exp: string) {
  const c = isPresent(exp) ? await verifySlot(hold, exp) : 'absent'
  return c === 'match' ? (await fsp.unlink(hold), false) : isPresent(exp) && c !== 'absent'
}
