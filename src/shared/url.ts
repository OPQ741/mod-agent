/**
 * 端点 URL 校验（`architecture-layers.md` §4）。
 *
 * 模型端点只接受 http(s)。`z.string().url()` 会放过 `ftp://`、`file://`，
 * 这类地址到第一次请求才会变成难懂的网络错误，不如在配置解析阶段就报清楚。
 *
 * 放在 `shared`：`config/settings`、`model/credentials`、`model/profiles` 共用同一条规则，
 * 放在 config 下会让 model 反向依赖 config。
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
   * 拒绝 `https://user:pass@host`：fetch 不接受带 userinfo 的 URL，
   * 而且凭证会留在 shell history 与配置文件里。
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
