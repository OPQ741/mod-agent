/**
 * CLI TUI 入口：全屏与滚动历史两种模式都由 React Ink 实现。
 *
 * 共享类型 / 摘要格式化在 `tui-shared.ts`；全屏实现见 `ink/tui-io.ts`，
 * 滚动历史实现见 `ink/scrollback.tsx`。这里仅保留稳定导出面。
 */

export type { TuiFinalInfo, TuiIo, TuiSplashInfo } from './tui-shared'
export { restoreTerminal } from './tui-shared'
export { createTuiIo } from './ink/tui-io'
export { createScrollbackTuiIo, sanitizeTerminalText } from './ink/scrollback'
