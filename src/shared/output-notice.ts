/**
 * 空输出的固定文案与包装（SWE-agent ACI 的一条纪律）。
 *
 * 模型分不清命令成功但没有输出，和工具崩了什么都没拿到，
 * 所以命令类工具的成功路径都要显式说明跑了、没输出。
 *
 * 放在 `shared`：`tools`、`validation` 与 `tools/builtin/repo` 共用同一句文案。
 */

/** 空输出的固定文案。 */
export const EMPTY_OUTPUT_NOTICE = 'Your command ran successfully and did not produce any output.'

export function withEmptyNotice(text: string): string {
  return text.trim().length === 0 ? EMPTY_OUTPUT_NOTICE : text
}
