/**
 * `mod config set-key`：交互式写入本地 API Key。
 *
 * 为什么需要这个子命令：Key 只能走环境变量或 `~/.mod/credentials`，而首次引导
 * 只在"完全没有凭证"时触发。Key 轮换、写坏、换槽位时，用户只剩手改 JSON 一条路。
 *
 * 边界：
 * - Key **不接受命令行参数**（会进进程列表与 shell history），只做隐藏输入；
 * - 不动 `settings.json`：provider / baseUrl / model 有各自的命令与归属；
 * - 不联网校验 Key，无效 Key 留给第一次真实请求暴露 401/403。
 */

import path from "node:path"

import { loadSettings } from "../config/settings.js"
import { EXIT_ERROR, EXIT_OK } from "../runtime/driver.js"
import { resolveWorkspaceTrust } from "./approval.js"
import { displayCredentialsPath, saveCredentials, type StoredProviderId } from "./credentials.js"
import type { CliIo } from "./io.js"
import { normalizeProviderId, resolveProvider } from "./provider.js"

export interface SetKeyInput {
  io: CliIo
  env: NodeJS.ProcessEnv
  cwd: string
  cliSettings?: string
  provider?: string
  homeDir?: string
  trustWorkspace?: boolean
}

export async function executeConfigSetKey(input: SetKeyInput): Promise<number> {
  const workspaceRoot = path.resolve(input.cwd)
  const workspaceTrusted = await resolveWorkspaceTrust(input.io, {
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

  let explicit: StoredProviderId | undefined
  if (input.provider) {
    const normalized = normalizeProviderId(input.provider)
    if (normalized !== "anthropic" && normalized !== "openai-compat") {
      input.io.err(`--provider 只支持 anthropic | openai-compat，收到 "${input.provider}"\n`)
      return EXIT_ERROR
    }
    explicit = normalized
  }

  const resolution = await resolveProvider({
    settings: loaded.settings,
    env: input.env,
    ...(input.homeDir ? { homeDir: input.homeDir } : {}),
  })
  const provider = explicit ?? resolution.id
  if (provider !== "anthropic" && provider !== "openai-compat") {
    input.io.err(
      `当前生效后端是 ${provider}，无法判断 Key 该写哪个槽位；请显式传 --provider anthropic|openai-compat。\n`,
    )
    return EXIT_ERROR
  }

  if (!input.io.isTty || !input.io.askSecret) {
    input.io.err(
      "当前终端不支持隐藏输入，不能用命令写 API Key；请改用环境变量（ANTHROPIC_API_KEY / OPENAI_API_KEY），" +
        "或手工写入 ~/.mod/credentials。\n",
    )
    return EXIT_ERROR
  }

  const secret = await input.io.askSecret(
    `? 粘贴 API Key（输入不回显，仅写入 ${displayCredentialsPath()}） `,
  )
  // 隐藏输入不走普通 readline，不会自动换行
  input.io.out("\n")
  if (secret === null) {
    input.io.err("已取消，未修改凭证。\n")
    return EXIT_OK
  }
  const apiKey = secret.trim()
  if (apiKey.length === 0) {
    input.io.err("Key 为空，未修改凭证。\n")
    return EXIT_ERROR
  }

  try {
    await saveCredentials({ provider, apiKey }, input.homeDir)
  } catch (err) {
    // 只报路径与原因，绝不把 Key 拼进错误
    input.io.err(
      `写入 ${displayCredentialsPath()} 失败：${err instanceof Error ? err.message : String(err)}\n`,
    )
    return EXIT_ERROR
  }

  input.io.out(`✓ API Key 已写入 ${displayCredentialsPath()}（后端 ${provider}，权限 0600）\n`)

  const settingsProvider = loaded.settings.provider
    ? normalizeProviderId(loaded.settings.provider)
    : undefined
  if (settingsProvider && settingsProvider !== provider) {
    input.io.err(
      `注意：settings.provider 是 ${loaded.settings.provider}，Key 写进了 ${provider} 槽；` +
        `把 provider 改成 ${provider} 后这个 Key 才会生效。\n`,
    )
  }
  input.io.out(
    "provider / baseUrl / model 仍在 settings.json；Key 未联网校验，首次真实请求才会暴露 401/403。\n",
  )
  return EXIT_OK
}
