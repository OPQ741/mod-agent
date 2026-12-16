/**
 * 沙箱模块入口：契约类型、两个后端实现与后端选择。
 *
 * - `restricted.ts`：受限子进程后端（默认档，无内核级隔离）
 * - `docker.ts`：Docker 后端与 `docker run` 参数构造
 * - `select.ts`：按配置选择后端，fail-closed
 */

export type { SandboxBackend, SandboxIsolationFacts, SandboxProbeResult } from './types'
export {
  DockerBackend,
  SANDBOX_CONTAINER_PREFIX,
  buildDockerRunArgs,
  containerUserFor,
  isRootlessDockerInfo,
  resolveContainerEnvNames,
  resolveDaemonMountSource,
} from './docker'
export { RestrictedSubprocessBackend } from './restricted'
export { applyWorkspaceSandboxPolicy, selectSandbox } from './select'
export type { SandboxSelection } from './select'
export { OutputBudget, runProcess, killTree } from './process-runner'
