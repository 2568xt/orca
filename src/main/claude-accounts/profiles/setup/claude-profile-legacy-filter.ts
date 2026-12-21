import { isDeepStrictEqual } from 'node:util'
import { ClaudeProfileSurfaceError } from '../claude-profile-report'
import * as priv from './claude-profile-private-settings'
import * as ps from './claude-profile-settings'

export type LegacySurface = 'settings.json' | 'settings.local.json'
type Rec = Record<string, unknown>
export type LegacyPlan = {
  kind: 'noop' | 'replace' | 'delete'
  nextText?: string
  nextRecord: Rec
  outcome: 'unchanged' | 'synced'
}

const utf8 = new TextDecoder('utf-8', { fatal: true })
const TOK = /\s*(?:("(?:[^"\\]|\\.)*")|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|([{}[\]:,]))/gy
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)
const bad = (m: string) => new ClaudeProfileSurfaceError('unreadable', m)
const eqP = (o: Rec, k: string, v: unknown) => Object.hasOwn(o, k) && isDeepStrictEqual(v, o[k])
const lossyNum = (s: string) =>
  !Number.isFinite(+s) || (/^-?\d+$/.test(s) && !Number.isSafeInteger(+s))

export function parseStrictProfileJson(raw: Buffer): Rec {
  let clean: string
  let parsed: unknown
  try {
    clean = utf8.decode(raw).replace(/^\uFEFF/, '')
    parsed = JSON.parse(clean)
  } catch {
    throw bad('Invalid JSON')
  }
  if (!isRec(parsed)) {
    throw bad('Expected object')
  }
  const stk: (Set<string> | null)[] = []
  let km = false
  for (const [, str, num, p] of clean.matchAll(TOK)) {
    const top = stk.at(-1)
    if (p) {
      void (p === '{'
        ? stk.push(new Set())
        : p === '['
          ? stk.push(null)
          : (p === '}' || p === ']') && stk.pop())
      km = p === '{' || Boolean(top && p === ',')
    } else if (str && top && km) {
      const k = String(JSON.parse(str))
      if (top.has(k)) {
        throw bad('Duplicate key')
      }
      top.add(k)
    } else if (num && lossyNum(num)) {
      throw bad('Lossy number')
    }
  }
  return parsed
}

export function planLegacySettingsMigration(
  s: LegacySurface,
  curRaw: Buffer | undefined,
  perRaw: Buffer | undefined,
  syncRaw: Buffer | undefined,
  defer: boolean
): LegacyPlan {
  const cur = curRaw ? parseStrictProfileJson(curRaw) : null
  const per = perRaw ? parseStrictProfileJson(perRaw) : null
  const sync = syncRaw ? parseStrictProfileJson(syncRaw) : null
  const [pObj, local] = [per ?? {}, s === 'settings.local.json']
  const defs = priv.selectSharedSettings(pObj)
  const digs = ps.digestSettings(defs)
  const mcpDig = isRec(pObj.mcpServers) ? ps.digestValue(pObj.mcpServers) : undefined
  const leg = { env: ps.legacyEnvDigests(pObj.env), mcpServers: mcpDig }
  const sl = sync?.statusLine
  const copied = isRec(sl) ? sl.copied : sl
  const nextRecord: Rec = { ...digs }
  const finish = (acct: Rec, next: Rec, del = false): LegacyPlan => {
    void (defer && next.hooks !== acct.hooks && ps.syncUserHooks(next, acct))
    if (defer || isRec(sl)) {
      const c = typeof copied === 'string' ? copied : undefined
      nextRecord.statusLine = ps.syncStatusLine(pObj, acct, next, c, defer)
    }
    if (del && !Object.keys(next).length) {
      return { kind: 'delete', nextRecord, outcome: 'synced' }
    }
    if (cur && JSON.stringify(next) === JSON.stringify(cur)) {
      return { kind: 'noop', nextRecord, outcome: 'unchanged' }
    }
    const nextText = `${JSON.stringify(next, null, 2)}\n`
    return { kind: 'replace', nextText, nextRecord, outcome: 'synced' }
  }
  if (!cur) {
    const skip = !per || (local && !Object.keys(defs).length)
    return skip ? { kind: 'noop', nextRecord, outcome: 'unchanged' } : finish({}, { ...defs })
  }
  if (local && perRaw && curRaw?.equals(perRaw)) {
    return finish(cur, { ...defs }, true)
  }
  let base = cur
  if (!local) {
    const drop = (k: string, v: unknown) => priv.isPrivateSetting(k) && eqP(pObj, k, v)
    const out = new Map(Object.entries(cur).filter(([k, v]) => !drop(k, v)))
    if (isRec(cur.env) && isRec(pObj.env)) {
      const [pE, e] = [pObj.env, Object.entries(cur.env)]
      const pK = new Set(Object.keys(priv.privateClaudeEnv(cur.env)))
      const kept = e.filter(([k, v]) => !(pK.has(k) && eqP(pE, k, v)))
      void (kept.length || !e.length ? out.set('env', Object.fromEntries(kept)) : out.delete('env'))
    }
    if (isRec(cur.mcpServers) && isRec(pObj.mcpServers) && isRec(defs.mcpServers)) {
      const [pS, sS] = [pObj.mcpServers, defs.mcpServers]
      const fix = ([n, v]: [string, unknown]) => [
        n,
        Object.hasOwn(sS, n) && eqP(pS, n, v) ? sS[n] : v
      ]
      out.set('mcpServers', Object.fromEntries(Object.entries(cur.mcpServers).map(fix)))
    }
    base = Object.fromEntries(out)
  }
  if (!sync) {
    return finish(base, { ...base })
  }
  const cIn = { kind: 'present' as const, value: base }
  const sIn = { kind: 'present' as const, value: sync }
  const m = ps.mergeSettings(defs, digs, cIn, sIn, leg)
  if (isRec(cur.mcpServers) && isRec(pObj.mcpServers)) {
    const pS = pObj.mcpServers
    const div = Object.entries(cur.mcpServers).filter(
      ([n, v]) => Object.hasOwn(pS, n) && !isDeepStrictEqual(v, pS[n])
    )
    if (div.length) {
      const prev = isRec(m.mcpServers) ? Object.entries(m.mcpServers) : []
      m.mcpServers = Object.fromEntries([...prev, ...div])
    }
  }
  return finish(base, m)
}
