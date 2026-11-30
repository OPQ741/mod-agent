/**
 * 旧配置迁移：把凭证文件里的 `provider` / `baseUrl` 搬到 settings。
 *
 * 历史原因，这两个字段曾经同时存在于 `~/.mod/credentials` 与
 * `~/.mod/settings.json`，出现"改了文件却没生效"的静默覆盖。现在约定：
 * - 凭证文件只存 API Key；
 * - `provider` / `baseUrl` / `model` 唯一归属 `~/.mod/settings.json`。
 *
 * 迁移规则：
 * 1. settings 已有的值不动（显式配置优先，迁移只补空缺）；
 * 2. 端点只在它所属的后端就是当前生效后端时才搬，避免把 OpenAI 端点搬给 Anthropic；
 * 3. settings 解析失败时不写、也不删旧字段 —— 宁可继续用旧回退，也不覆盖用户配置。
 */

import { existsSync } from "node:fs"
import os from "node:os"

import {
  loadCredentials,
  stripDeprecatedCredentialFields,
  type CredentialSlot,
  type StoredCredentials,
} from "./credentials.js"
import {
  displaySettingsPath,
  readSettingsFile,
  saveUserSettings,
  userSettingsPath,
  type SettingsInput,
} from "../config/settings.js"

export interface CredentialMigrationResult {
  /** 是否改动了任何一个文件。 */
  changed: boolean
  /** 给人读的迁移说明（成功或跳过原因），不含任何凭证内容。 */
  notes: string[]
}

export async function migrateLegacyCredentials(
  homeDir: string = os.homedir(),
): Promise<CredentialMigrationResult> {
  const loaded = await loadCredentials(homeDir)
  const values = loaded.values
  if (!values) {
    return {
      changed: false,
      notes: loaded.error ? [`凭证文件无法读取，跳过迁移：${loaded.error}`] : [],
    }
  }

  const legacyProvider = values.provider
  const hasLegacyBaseUrl = Boolean(values.anthropic?.baseUrl || values.openai?.baseUrl)
  if (!legacyProvider && !hasLegacyBaseUrl) return { changed: false, notes: [] }

  const settingsFile = userSettingsPath(homeDir)
  let existing: SettingsInput = {}
  if (existsSync(settingsFile)) {
    const parsed = await readSettingsFile(settingsFile)
    if (!parsed.ok) {
      return {
        changed: false,
        notes: [
          `未迁移凭证文件里的废弃字段：${settingsFile} 解析失败（${parsed.error}）；` +
            "修好后下次启动会自动迁移",
        ],
      }
    }
    existing = parsed.value
  }

  const patch: SettingsInput = {}
  const moved: string[] = []
  if (!existing.provider && legacyProvider) {
    patch.provider = legacyProvider
    moved.push(`provider=${legacyProvider}`)
  }

  /**
   * 端点要跟"它属于哪个后端"对齐：settings 里已有 provider 时以它为准，
   * 否则用凭证文件里保存的 provider。对不上就不搬 —— 搬错端点比不搬更糟。
   */
  const effectiveProvider = existing.provider ?? legacyProvider
  const providerBaseUrl =
    effectiveProvider === "anthropic"
      ? values.anthropic?.baseUrl
      : effectiveProvider === "openai-compat"
        ? values.openai?.baseUrl
        : undefined
  if (!existing.baseUrl && providerBaseUrl) {
    patch.baseUrl = providerBaseUrl
    moved.push(`baseUrl=${providerBaseUrl}`)
  }

  const notes: string[] = []
  let changed = false
  if (moved.length > 0) {
    try {
      await saveUserSettings(patch, homeDir)
      changed = true
      notes.push(`已把凭证文件里的 ${moved.join(" · ")} 迁移到 ${displaySettingsPath()}`)
    } catch (err) {
      return {
        changed: false,
        notes: [
          `迁移失败：${err instanceof Error ? err.message : String(err)}（凭证文件保持原样，运行行为不变）`,
        ],
      }
    }
  }

  /**
   * settings 只有一个全局 baseUrl，装不下"另一个后端"的端点。删掉它，用户
   * 切回那个后端时配置就静默没了 —— 所以这类端点留在凭证文件，等它成为
   * 生效后端时再迁移；其余废弃字段照常清理。
   */
  const keepBaseUrl: CredentialSlot[] = []
  if (!existing.baseUrl) {
    if (effectiveProvider !== "anthropic" && values.anthropic?.baseUrl) {
      keepBaseUrl.push("anthropic")
    }
    if (effectiveProvider !== "openai-compat" && values.openai?.baseUrl) {
      keepBaseUrl.push("openai")
    }
  }

  const stripped = await stripDeprecatedCredentialFields(homeDir, keepBaseUrl)
  if (stripped) {
    changed = true
    notes.push("已从 ~/.mod/credentials 移除废弃的 provider/baseUrl：凭证文件只保留 API Key")
  }
  // 只在本次真的动过文件时提示一次；否则每次启动都念一遍同一句，纯噪音
  if (changed && keepBaseUrl.length > 0) {
    notes.push(
      `${keepBaseUrl.join(" / ")} 的旧端点暂未迁移（当前生效后端是 ${effectiveProvider ?? "未知"}），` +
        "将留在 ~/.mod/credentials，切回该后端后自动迁移",
    )
  }
  return { changed, notes }
}

/** 仅用于测试与诊断：列出当前凭证文件里仍存在的废弃字段名。 */
export function legacyCredentialFields(values: StoredCredentials): string[] {
  const fields: string[] = []
  if (values.provider) fields.push("provider")
  if (values.anthropic?.baseUrl) fields.push("anthropic.baseUrl")
  if (values.openai?.baseUrl) fields.push("openai.baseUrl")
  return fields
}
