/**
 * 加载"经过信任判定"的分层配置。
 *
 * doctor / config / set-key / 主命令都走同一条路径：解析工作区根 → 检查（或写入）
 * 工作区信任 → 按信任状态加载 settings。抽在一处，避免各命令对 `trustWorkspace` /
 * `homeDir` / `cliSettings` 的透传细节各自漂移。
 */

import path from 'node:path'

import { loadSettings, type LoadedSettings } from '../config/settings'
import { resolveWorkspaceTrust } from './approval'
import type { CliIo } from './io'

export interface TrustedSettingsInput {
  cwd: string
  cliSettings?: string
  homeDir?: string
  trustWorkspace?: boolean
}

export interface TrustedSettings {
  workspaceRoot: string
  workspaceTrusted: boolean
  loaded: LoadedSettings
}

export async function loadTrustedSettings(
  io: CliIo,
  input: TrustedSettingsInput,
): Promise<TrustedSettings> {
  const workspaceRoot = path.resolve(input.cwd)
  const workspaceTrusted = await resolveWorkspaceTrust(io, {
    workspaceRoot,
    ...(input.homeDir ? { homeDir: input.homeDir } : {}),
    explicitTrust: input.trustWorkspace === true,
  })
  const loaded = await loadSettings({
    cwd: workspaceRoot,
    workspaceTrusted,
    ...(input.cliSettings ? { cliSettings: input.cliSettings } : {}),
    ...(input.homeDir ? { homeDir: input.homeDir } : {}),
  })
  return { workspaceRoot, workspaceTrusted, loaded }
}
