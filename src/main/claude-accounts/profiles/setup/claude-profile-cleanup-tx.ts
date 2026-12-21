import { unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { PipedProcessSpawner } from '@orca/process-host/process-spec'
import { runSerializedForClaudeConfig } from '../../../claude/configuration/claude-global-config-lock'
import { probeExclusiveMoveCapability } from '../../../filesystem/exclusive-move-probe'
import * as paths from '../claude-profile-paths'
import * as rep from '../claude-profile-report'
import * as io from './claude-profile-cleanup-io'
import * as flt from './claude-profile-legacy-filter'

export { retireCompletedCleanupTx } from './claude-profile-cleanup-io'
export type CleanupOptions = {
  program?: string
  spawn?: PipedProcessSpawner
  onStep?: (s: string) => void | Promise<void>
  beforeMarker?: () => void | Promise<void>
}
export type CleanupResult = { allDone: boolean; handled: Set<string>; blocked: Set<string> }
type Step = 'target' | 'sync'

export async function runLegacySettingsCleanup(
  profile: paths.ClaudeProfileDescriptor,
  defaultHome: string,
  defer: boolean,
  isPriv: (source: string, kind: 'settings' | 'shared') => Promise<boolean>,
  report: rep.ClaudeProfileReport,
  opts?: CleanupOptions
): Promise<CleanupResult> {
  const [home, handled, blocked] = [profile.home, new Set<string>(), new Set<string>()]
  const fail = (s: flt.LegacySurface, e: unknown) => {
    blocked.add(s)
    report.surfaces[s] = 'failed'
    rep.warnClaudeProfile(report, s, e)
  }
  const out = (allDone: boolean): CleanupResult => ({ allDone, handled, blocked })
  const blockAll = (e: unknown) => (io.SURFACES.forEach((s) => fail(s, e)), out(false))
  return runSerializedForClaudeConfig(home, async () => {
    let locked: Awaited<ReturnType<typeof io.openCleanupSession>>
    try {
      locked = await io.openCleanupSession(home, opts)
    } catch (e) {
      return blockAll(e)
    }
    const { dir, txPath, session } = locked
    try {
      const mPath = paths.claudeProfileMarkerPath(profile)
      const [homeId, mRead] = await Promise.all([
        io.assertRealDir(home),
        io.readVerifiedFile(mPath)
      ])
      if (!mRead.raw) {
        return out(false)
      }
      const cv = paths.validateProfileMarkerObject(flt.parseStrictProfileJson(mRead.raw), profile)
      if ((cv.cleanupVersion ?? 0) >= paths.CLAUDE_PROFILE_CLEANUP_VERSION) {
        return out(true)
      }
      const slots = (s: flt.LegacySurface) => io.slotsFor(home, dir, s)
      const txRead = await io.readVerifiedFile(txPath)
      let rec: io.TxRecord
      if (txRead.raw) {
        const parsed = io.parseTxRecord(flt.parseStrictProfileJson(txRead.raw), homeId)
        if (!parsed) {
          return blockAll(io.surfErr('retained-conflict', 'Invalid tx record'))
        }
        if ((rec = parsed).done) {
          return out(true)
        }
      } else {
        const pOpts = { probeParentDir: dir, sameVolumeDir: home, ...opts }
        const pr = await probeExclusiveMoveCapability(pOpts)
        if (!pr.supported) {
          const code = pr.code === 'EXDEV' ? 'cross-filesystem' : 'failed'
          return blockAll(io.surfErr(code, pr.reason))
        }
        const [base, surf]: [io.TxRecord['base'], io.TxRecord['surf']] = [
          { 'settings.json': 'unestablished', 'settings.local.json': 'unestablished' },
          { 'settings.json': 'pending', 'settings.local.json': 'pending' }
        ]
        for (const s of io.SURFACES) {
          const old = await io.inspectOldDraft(home, s)
          const r = await io.readVerifiedFile(slots(s)[0]).catch(() => ({ snap: 'unestablished' }))
          ;[base[s], surf[s]] = [
            r.snap,
            old === 'done' ? 'done' : old === 'pending' ? 'conflict' : 'pending'
          ]
        }
        rec = { v: 1, home: homeId, done: false, base, surf, op: null }
        await io.writePrivateJsonAtomic(txPath, rec)
      }
      const save = () => io.writePrivateJsonAtomic(txPath, rec)
      const hook = async (n: string) => void (await opts?.onStep?.(n))
      const slotOf = (op: io.ActiveOp, st: Step) => {
        const [t, sg, hd, y, ySg, yHd] = slots(op.s)
        return st === 'sync' ? ([y, ySg, yHd, op.expS] as const) : ([t, sg, hd, op.expT] as const)
      }
      const settle = async (s: flt.LegacySurface, cf: boolean, msg?: string) => {
        ;[rec.surf[s], rec.op] = [cf ? 'conflict' : 'done', null]
        await save()
        if (cf) {
          throw io.surfErr('retained-conflict', msg ?? 'Held file modified')
        }
      }
      const resetOp = (op: io.ActiveOp, st: Step) =>
        st === 'sync'
          ? void Object.assign(op, { step: 'target', ph: 'committed', st: undefined })
          : (rec.op = null)
      const rollback = async (op: io.ActiveOp, st: Step, d: string, force = false) => {
        const [target, stage, hold] = slotOf(op, st)
        await (op.ph !== 'disarming' && ((op.ph = 'disarming'), save()))
        const ok = await io.restoreHold(session, hold, target)
        await unlink(stage).catch(() => {})
        await ((force || !ok) && settle(op.s, true, d))
        resetOp(op, st)
        await save()
      }
      const swapSlot = async (
        op: io.ActiveOp,
        st: Step,
        next: Buffer | null,
        reval?: () => Promise<boolean>
      ) => {
        const [sync, [target, stage, hold, exp]] = [st === 'sync', slotOf(op, st)]
        const stSnap = next ? await io.writeExclusiveFile(stage, next) : undefined
        Object.assign(op, { step: st, ph: 'armed', st: stSnap })
        try {
          await ((rec.op = op), save())
        } catch (e) {
          resetOp(op, st)
          await (stSnap && unlink(stage).catch(() => {}))
          throw e
        }
        await hook(sync ? 'after-sync-arm' : 'after-arm')
        const abort = async (d: string, force = false): Promise<never> => {
          await rollback(op, st, d, force)
          throw io.surfErr('locked', d)
        }
        if (io.isPresent(exp)) {
          const mv = await session.move(target, hold)
          await (!mv.ok && abort(`Hold failed (${mv.code})`))
          await hook(sync ? 'after-sync-hold' : next ? 'after-hold' : 'after-delete-hold')
          const hOk = (await io.verifySlot(hold, exp)) === 'match'
          const sOk = !stSnap || (await io.verifySlot(stage, stSnap)) === 'match'
          await ((!hOk || !sOk || (reval && !(await reval()))) &&
            abort('Inputs changed after hold'))
        }
        if (next) {
          const pub = await session.move(stage, target)
          await (!pub.ok && abort(`Install failed (${pub.code})`, pub.kind === 'occupied'))
          await hook(sync ? 'after-sync-install' : 'after-install')
        }
        if (!sync) {
          await (Object.assign(op, { ph: 'committed', st: undefined }), save())
          await hook('after-commit')
        }
        return io.retireHold(hold, exp)
      }
      const finishSync = async (op: io.ActiveOp, hadC: boolean, skipSwap = false) => {
        let cf = hadC
        if (!skipSwap) {
          const desired = Buffer.from(`${JSON.stringify(op.sync)}\n`, 'utf8')
          const cur = await io.readVerifiedFile(slots(op.s)[3])
          if (!cur.raw?.equals(desired)) {
            await (!io.snapsEqual(cur.snap, op.expS) && settle(op.s, true, 'Sync changed'))
            cf = (await swapSlot(op, 'sync', desired)) || hadC
          }
        }
        await settle(op.s, cf)
      }
      const checkStep = async (op: io.ActiveOp, st: Step) => {
        const [, stage, hold, exp] = slotOf(op, st)
        if (st === 'target' && op.ph === 'armed' && op.k === 'delete') {
          return (await io.verifySlot(hold, exp)) !== 'absent'
            ? true
            : (await rollback(op, 'target', 'Delete hold missing'), false)
        }
        const s =
          op.ph === 'disarming' ? 'match' : op.st ? await io.verifySlot(stage, op.st) : 'mismatch'
        if (s === 'match') {
          return (await rollback(op, st, 'Competing file blocked rollback'), false)
        }
        await (s !== 'absent' && settle(op.s, true, 'Staged file mismatch'))
        const hc = await io.verifySlot(hold, exp)
        const badH = (io.isPresent(exp) && hc === 'absent') || (exp === 'absent' && hc !== 'match')
        await (badH && settle(op.s, true, 'Missing held evidence'))
        return true
      }
      if (rec.op) {
        const op = rec.op
        try {
          const needT = op.step === 'target' && op.ph !== 'committed'
          const ok =
            !needT ||
            ((await checkStep(op, 'target')) &&
              (Object.assign(op, { ph: 'committed', st: undefined }), await save(), true))
          if (ok) {
            const [, , hd, , , yHd] = slots(op.s)
            const tC = op.k !== 'sync-only' && (await io.retireHold(hd, op.expT))
            const sDone = op.step === 'sync' && (await checkStep(op, 'sync'))
            await finishSync(op, tC || (sDone && (await io.retireHold(yHd, op.expS))), sDone)
            handled.add(op.s)
            report.surfaces[op.s] = 'synced'
          }
        } catch (e) {
          fail(op.s, e)
        }
      }
      for (const s of io.SURFACES) {
        if (rec.surf[s] !== 'pending') {
          void (
            rec.surf[s] === 'conflict' &&
            !blocked.has(s) &&
            fail(s, io.surfErr('retained-conflict', 'Conflict preserved'))
          )
          continue
        }
        try {
          if (rec.base[s] === 'unestablished') {
            throw io.surfErr('unreadable', `Unestablished ${s}`)
          }
          const [[t, , , y], src] = [slots(s), join(defaultHome, s)]
          const tR = await io.readVerifiedFile(t)
          const same = io.snapsEqual(tR.snap, rec.base[s])
          if (!same || (await isPriv(src, 'settings'))) {
            rec.surf[s] = 'done'
            await save()
            void (same && (handled.add(s), (report.surfaces[s] = 'absent')))
            continue
          }
          await io.assertNoSourceAlias(src, tR.snap)
          const [sR, yR] = await Promise.all([io.readVerifiedFile(src), io.readVerifiedFile(y)])
          const plan = flt.planLegacySettingsMigration(s, tR.raw, sR.raw, yR.raw, defer)
          const k = plan.kind === 'noop' ? 'sync-only' : plan.kind
          const op: io.ActiveOp = {
            s,
            k,
            step: 'target',
            ph: k === 'sync-only' ? 'committed' : 'armed',
            expT: tR.snap,
            expS: yR.snap,
            sync: plan.nextRecord
          }
          const reval = async () => {
            const [rS, rY] = await Promise.all([io.readVerifiedFile(src), io.readVerifiedFile(y)])
            const sOk = sR.raw ? Boolean(rS.raw?.equals(sR.raw)) : !rS.raw
            return io.snapsEqual(rY.snap, yR.snap) && sOk
          }
          const next = plan.nextText ? Buffer.from(plan.nextText, 'utf8') : null
          const c =
            k === 'sync-only'
              ? ((rec.op = op), await save(), false)
              : await swapSlot(op, 'target', next, reval)
          await finishSync(op, c)
          handled.add(s)
          report.surfaces[s] = plan.outcome
        } catch (e) {
          fail(s, e)
          if (!session.held() || rec.op !== null) {
            const left = (r: flt.LegacySurface) =>
              !handled.has(r) && !blocked.has(r) && rec.surf[r] !== 'done'
            io.SURFACES.filter(left).forEach((r) =>
              fail(r, io.surfErr('locked', 'Cleanup interrupted'))
            )
            break
          }
        }
      }
      const allDone = rec.op === null && io.SURFACES.every((s) => rec.surf[s] === 'done')
      await (allDone && session.held() && ((rec.done = true), save()))
      return out(allDone)
    } catch (e) {
      return blockAll(e)
    } finally {
      await session.close().catch(() => {})
    }
  })
}
