/**
 * 端点 URL 校验（`architecture-layers.md` §4）。
 *
 * 模型端点只接受 http(s)。`z.string().url()` 会放过 `ftp://`、`file://`，
 * 而这些协议根本到不了模型服务：让它在第一次请求时变成一条难解释的网络错误，
 * 不如在配置解析阶段就说清楚。
 *
 * 放在 `shared` 是因为三个地方要用同一条规则：`config/settings`（用户设置）、
 * `model/credentials`（凭证文件）与 `model/profiles`（画像文件）。挂在 config 下
 * 会让 model 反向依赖 config，而它本身只是纯校验。
 */

import { z } from 'zod'

export const HttpUrlSchema = z
  .string()
  .trim()
  .url()
  .refine(
    (value) => {
      try {
        const protocol = new URL(value).protocol
        return protocol === 'http:' || protocol === 'https:'
      } catch {
        return false
      }
    },
    { message: '必须是 http(s) 地址' },
  )
  /**
   * 拒绝 `https://user:pass@host`：fetch 本来就会拒绝带 userinfo 的 URL，
   * 而且这种写法会把凭证留在 shell history 与配置文件里。
   */
  .refine(
    (value) => {
      try {
        const url = new URL(value)
        return url.username === '' && url.password === ''
      } catch {
        return false
      }
    },
    { message: '端点里不要内嵌用户名/密码，凭证只放环境变量或 ~/.mod/credentials' },
  )
