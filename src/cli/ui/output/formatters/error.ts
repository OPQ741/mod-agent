/**
 * 错误与审批原因的人话说明。
 *
 * 从 `render.ts` 拆出：纯函数，供 text 渲染、TUI 与审批提示共用。
 * 错误码仍保留给调用方用于查日志；这里只决定主句怎么说、下一步怎么做。
 */

/**
 * 工具失败的人话说明（含怎么修复）。终端不该只甩一个错误码给用户看；
 * 错误码仍保留在末尾用于查日志，但主句要说清发生了什么、下一步怎么办。
 */
export function formatToolFailure(code: string | undefined, message?: string): string {
  const clean = message?.replace(/\s+/gu, ' ').trim() ?? ''
  if (code === 'INVALID_INPUT') {
    if (/Not in plan mode and this task has no plan yet/i.test(clean)) {
      return '当前不在计划模式，也还没有已提交的计划；请先调用 plan.enter_plan_mode 再提交'
    }
    if (/Duplicate step id/i.test(clean)) return `计划步骤 id 重复：${clean}`
    if (/depends on unknown step/i.test(clean)) return `计划步骤依赖了不存在的 id：${clean}`
    if (/Dependency cycle/i.test(clean)) return `计划步骤依赖成环：${clean}`
    return clean.length > 0
      ? `参数不合法：${clipFailureText(clean)}`
      : '参数不合法，请检查工具调用参数'
  }
  switch (code) {
    case 'READ_BEFORE_EDIT':
      if (/^File not found/i.test(clean)) {
        return '文件不存在：修改已有文件前要先读它；新建文件请用 repo.write_file'
      }
      return '修改前需先读取该文件：先用 repo.read_file 读取当前内容，再重试编辑'
    case 'MTIME_CHANGED':
      return '文件在你读取后已被外部改动，需要重新读取后再编辑'
    case 'EDIT_NOT_FOUND':
      return '要替换的原文不存在，文件未改动；请重新阅读文件后重试'
    case 'EDIT_NOT_UNIQUE':
      return '要替换的原文匹配到多处，请补充上下文使其唯一，或显式允许多处替换'
    case 'PATCH_CONFLICT':
      return clean.length > 0 && /already exists/i.test(clean)
        ? '目标文件已存在；覆盖需显式传 overwrite:true，或改用 repo.edit_file'
        : '文件内容与预期不一致，本次未写入'
    case 'FILE_TOO_LARGE':
      return '文件超过大小限制'
    case 'PATH_POLICY_VIOLATION':
      return '路径不在允许写入的工作区内，已拒绝执行'
    case 'TOOL_SCHEMA_INVALID':
      return clean.length > 0
        ? `工具参数不符合要求：${clipFailureText(clean)}`
        : '工具参数不符合要求'
    case 'TOOL_NOT_FOUND':
      return '工具不可用或尚未启用；可先用 tool_search 激活'
    case 'TOOL_PERMISSION_DENIED':
    case 'DENIAL_LIMIT_REACHED':
      return '权限策略拒绝了这次操作'
    case 'TOOL_TIMEOUT':
      return '执行超时'
    case 'TOOL_CANCELLED':
      return '执行已取消'
    case 'COMMAND_EXIT_NONZERO':
      return '命令退出码非 0，执行失败'
    case 'MCP_TIMEOUT':
    case 'MCP_CONNECT_FAILED':
      return '外部工具服务连接失败或超时'
    case undefined:
      break
  }
  if (clean.length > 0) return clipFailureText(clean)
  return code ? `执行失败（${code}）` : '执行失败'
}

function clipFailureText(text: string): string {
  return text.length > 120 ? `${text.slice(0, 119)}…` : text
}

/**
 * 任务级失败的人话说明：不再把 Budget exhausted 这类英文短句直接甩给用户，
 * 能指出下一步动作的就顺手给出（例如调高预算后用 /resume 继续）。
 */
export function formatTaskFailure(code: string | undefined, message?: string): string {
  const clean = message?.replace(/\s+/gu, ' ').trim() ?? ''
  switch (code) {
    case 'BUDGET_EXCEEDED': {
      const exceeded = /^Budget exceeded on (\w+): used (.+?), limit (.+)$/i.exec(clean)
      if (exceeded?.[1] && exceeded[2] && exceeded[3]) {
        const labels: Record<string, string> = {
          rounds: '轮次',
          toolCalls: '工具调用次数',
          costUsd: '费用',
          wallClockMs: '运行时长',
          inputTokens: '输入 token',
        }
        const label = labels[exceeded[1]] ?? exceeded[1]
        return `${label}已达上限（已用 ${exceeded[2]}，上限 ${exceeded[3]}）；调高预算后可用 /resume 继续`
      }
      return '已达到本次任务的轮次、费用或时长上限；调高预算后可用 /resume 继续'
    }
    case 'MODEL_AUTH_FAILED':
      return '模型鉴权失败：检查 API Key 与后端配置后重试'
    case 'MODEL_RATE_LIMIT':
      return '模型请求被限流：稍后重试或降低请求频率'
    case 'MODEL_TIMEOUT':
      return '模型响应超时：检查网络或代理后重试'
    case 'MODEL_NETWORK':
      return clean.length > 0
        ? `模型网络请求失败：${clipFailureText(clean)}`
        : '模型网络请求失败：检查网络或代理后重试'
    case 'MODEL_EXHAUSTED':
      return '模型多次重试仍然失败：检查服务状态与网络后重试'
    case 'MODEL_BAD_REQUEST':
      return clean.length > 0 ? `模型拒绝了请求：${clipFailureText(clean)}` : '模型拒绝了请求参数'
    case 'MODEL_INVALID_OUTPUT':
      return clean.length > 0
        ? `模型返回内容无法解析：${clipFailureText(clean)}`
        : '模型返回内容无法解析'
    case 'NO_PROGRESS':
      return '多轮执行没有产生新进展：任务已停止，请缩小范围或补充信息后用 /resume 继续'
    case 'TEST_FAILED':
      return '回归测试未通过且修复轮次已用尽：查看下方验证结果，修复后可用 /resume 继续'
    case 'CHANGE_SCOPE_EXCEEDED':
      return '改动超出允许范围，任务已停止：请缩小任务范围后重试'
    case 'TOOL_FAILED':
      return clean.length > 0
        ? `工具执行异常：${clipFailureText(clean)}`
        : '工具执行异常，任务已停止'
    case undefined:
      break
  }
  if (/^Budget exhausted/i.test(clean)) {
    return '已达到本次任务的轮次、费用或时长上限；调高预算后可用 /resume 继续'
  }
  if (clean.length > 0) return clipFailureText(clean)
  return code ? `执行失败（${code}）` : '执行失败'
}

/** 策略层的审批原因常是英文模板；给终端用户一个顺眼的中文说明，未知原因原样返回。 */
export function formatApprovalReason(reason: string | undefined): string {
  const raw = reason?.trim() ?? ''
  if (raw.length === 0) return '未说明'
  if (/^Default mode requires interactive confirmation$/i.test(raw)) {
    return '默认权限档位下，这项操作需要你确认'
  }
  if (/^Auto-mode classifier is unsure; falling back to confirmation$/i.test(raw)) {
    return '自动判定没有把握，需要你确认'
  }
  if (/^acceptEdits mode still asks for commands and external effects$/i.test(raw)) {
    return 'acceptEdits 档位下，命令和外部副作用仍需确认'
  }
  const askRule = /^Explicit ask rule:\s*(.+)$/i.exec(raw)
  if (askRule?.[1]) return `命中要求确认的规则：${askRule[1]}`
  return raw
}
