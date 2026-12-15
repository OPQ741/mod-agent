/**
 * 空输出的固定文案与包装（SWE-agent ACI 的一条纪律）。
 *
 * 沉默是歧义的：模型分不清"命令成功但没有输出"和"工具崩了、什么都没拿到"。
 * 所以所有命令类工具的成功路径都必须显式给一句"跑了，没输出"。
 *
 * 放在 `shared` 是因为 `tools`（命令执行）、`validation`（校验报告）与
 * `tools/builtin/repo` 都要用同一句文案 —— 三处各写一份，措辞迟早会漂。
 */

/** 空输出的固定文案（SWE-agent ACI）：沉默是歧义的，模型分不清成功无输出与工具崩了。 */
export const EMPTY_OUTPUT_NOTICE = 'Your command ran successfully and did not produce any output.'

export function withEmptyNotice(text: string): string {
  return text.trim().length === 0 ? EMPTY_OUTPUT_NOTICE : text
}
