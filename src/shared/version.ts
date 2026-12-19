/**
 * 构建期版本号读取。
 *
 * `__MOD_AGENT_VERSION__` 由 `scripts/build.mjs` 与 `vitest.config.ts` 的 `define` 注入
 * （见 AGENTS.md 硬性边界：不要再按 `import.meta.url` 找 `package.json`）。
 * 直接以 source 运行时没有该全局，回落到 `0.0.0-dev`。
 */
declare const __MOD_AGENT_VERSION__: string

export function readAgentVersion(): string {
  return typeof __MOD_AGENT_VERSION__ === 'string' && __MOD_AGENT_VERSION__ !== ''
    ? __MOD_AGENT_VERSION__
    : '0.0.0-dev'
}
