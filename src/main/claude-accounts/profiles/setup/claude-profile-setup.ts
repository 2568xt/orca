import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { privateProfileFiles, SETTINGS_FILES } from './claude-profile-sharing'
import { syncClaudeProfileSettings } from './claude-profile-settings'
import type { AgentHookInstallStatus } from '../../../../shared/agent-hook-listener/configuration/agent-hook-types'
import { shareClaudeProfileHistory } from './claude-profile-history'
import {
  CLAUDE_PROFILE_CLEANUP_VERSION,
  claudeProfileMarkerPath,
  resolveClaudeDefaultHome,
  prepareClaudeProfileDirectory,
  type ClaudeProfileDescriptor,
  type PreparedClaudeProfile
} from '../claude-profile-paths'
import { provisionClaudeProfile } from './claude-profile-provisioning'
import {
  ClaudeProfileSurfaceError,
  createClaudeProfileReport,
  runClaudeProfileSurface,
  warnClaudeProfile,
  type ClaudeProfileReport
} from '../claude-profile-report'
import * as cleanup from './claude-profile-cleanup-tx'

/** `refused` means ownership validation failed before any writes. */
export type ClaudeProfileSetupReport = ClaudeProfileReport & { outcome: 'refused' | 'prepared' }

/** Run on the execution host; WSL profiles must be set up inside the guest. */
export async function provisionClaudeAccountProfile(args: {
  dataRoot: string
  profile: ClaudeProfileDescriptor
  userHome: string
  /** The user's own CLAUDE_CONFIG_DIR; defaults to `~/.claude`. */
  userConfigDir?: string
  /** Runs after settings are copied so hook entries survive; null disables installation. */
  installHooks: ((target: { configDir: string }) => AgentHookInstallStatus) | null
  skipManagedHooks?: boolean
  resumeHooksOnly?: boolean
  platform?: NodeJS.Platform
  cleanup?: cleanup.CleanupOptions
}): Promise<ClaudeProfileSetupReport> {
  const platform = args.platform ?? process.platform
  const report = createClaudeProfileReport()
  let prepared: PreparedClaudeProfile
  try {
    if (args.profile.target.runtime === 'wsl' && platform === 'win32') {
      throw new ClaudeProfileSurfaceError('invalid-profile', 'WSL profiles are set up in the guest')
    }
    if (
      args.resumeHooksOnly &&
      (!existsSync(claudeProfileMarkerPath(args.profile)) || !existsSync(args.profile.home))
    ) {
      throw new ClaudeProfileSurfaceError('invalid-profile', 'Claude profile is no longer prepared')
    }
    prepared = prepareClaudeProfileDirectory(
      args.dataRoot,
      args.profile,
      args.userHome,
      args.userConfigDir
    )
    if (
      args.resumeHooksOnly &&
      !prepared.firstSetup &&
      (prepared.cleanupVersion ?? 0) < CLAUDE_PROFILE_CLEANUP_VERSION
    ) {
      throw new ClaudeProfileSurfaceError('locked', 'Cleanup pending')
    }
  } catch (error) {
    report.surfaces.profile = 'failed'
    warnClaudeProfile(report, 'profile', error)
    return { outcome: 'refused', ...report }
  }
  const home = args.profile.home
  const defaultHome = resolveClaudeDefaultHome(args.userHome, args.userConfigDir)
  const needsCleanup =
    !prepared.firstSetup && (prepared.cleanupVersion ?? 0) < CLAUDE_PROFILE_CLEANUP_VERSION
  let [hooksBlocked, cleanupDone] = [false, prepared.firstSetup]
  if (args.resumeHooksOnly) {
    for (const name of SETTINGS_FILES) {
      await runClaudeProfileSurface(report, name, () =>
        syncClaudeProfileSettings(
          join(defaultHome, name),
          join(home, name),
          join(dirname(home), name.replace('.json', '-sync.json')),
          'resume'
        )
      )
    }
  } else {
    let skipSettingsSurfaces: Set<string> | undefined
    if (needsCleanup) {
      const isPriv = privateProfileFiles(defaultHome, [join(args.userHome, '.claude.json')])
      const res = await cleanup.runLegacySettingsCleanup(
        args.profile,
        defaultHome,
        Boolean(args.skipManagedHooks),
        isPriv,
        report,
        args.cleanup
      )
      skipSettingsSurfaces = new Set([...res.handled, ...res.blocked])
      ;[hooksBlocked, cleanupDone] = [res.blocked.has('settings.json'), res.allDone]
    }
    const shared = { profileHome: home, userHome: args.userHome, userConfigDir: args.userConfigDir }
    for (const step of [
      () => shareClaudeProfileHistory({ ...shared, platform }),
      () =>
        provisionClaudeProfile({
          ...shared,
          platform,
          firstSetup: prepared.firstSetup,
          skipManagedHooks: args.skipManagedHooks,
          skipSettingsSurfaces
        })
    ]) {
      try {
        const part = await step()
        Object.assign(report.surfaces, part.surfaces)
        report.warnings.push(...part.warnings)
      } catch (error) {
        warnClaudeProfile(report, 'profile', error)
      }
    }
  }
  const installHooks = args.installHooks
  await runClaudeProfileSurface(report, 'hooks', () => {
    if (hooksBlocked) {
      throw new ClaudeProfileSurfaceError('locked', 'Claude settings cleanup is incomplete')
    }
    if (!installHooks || args.skipManagedHooks) {
      return 'absent'
    }
    const status = installHooks({ configDir: home })
    if (status.state !== 'installed') {
      throw new Error(status.detail ?? `Claude hooks ${status.state}`)
    }
    return 'merged'
  })
  // Mark last so interrupted setup is retried before the next launch.
  if (!args.resumeHooksOnly && (prepared.firstSetup || (needsCleanup && cleanupDone))) {
    await (needsCleanup && args.cleanup?.beforeMarker?.())
    prepared.markSetUp(CLAUDE_PROFILE_CLEANUP_VERSION)
    await (needsCleanup && cleanup.retireCompletedCleanupTx(home))
  }
  return { outcome: 'prepared', ...report }
}
