/**
 * 沙箱后端抽象（security.md §3 / architecture.md「沙箱 / 运行时抽象」）。
 *
 * 单进程 CLI 也把执行内核与交互界面分开，后续接远程 agent 或云端长任务时内核不用动。
 */

import type {
  CommandOutputChunk,
  CommandRequestInput,
  CommandResult,
  NetworkProfile,
} from '../shared/contracts'

/**
 * 后端实际具备的隔离能力。
 *
 * 让"能不能断网"成为可查询的事实，不必从错误码反推。受限子进程后端做不到网络隔离，
 * 它的"默认 none"只是意图拦截。调用方据此决定默认档位与是否允许 `none`。
 */
export interface SandboxCapabilities {
  /** 能否真正阻断网络出口，启发式拒绝不算。 */
  networkIsolation: boolean
  /** 能否限制文件系统可见性（只有授权工作区可见/可写）。 */
  filesystemIsolation: boolean
}

/**
 * 容器里实际以哪个用户身份跑。
 *
 * `root` 单独成一支：Windows 宿主拿不到工作区属主，没有 `--user` 时容器内就是 root。
 * 这是已知的降级（文件系统隔离、掉能力、no-new-privileges 仍然生效），
 * 需要让 doctor 与交付报告能直接读到。
 *
 * 两种 root 原因要分开：`no-uid-mapping` 是宿主平台拿不到属主（win32），
 * `workspace-owned-by-root` 是工作区本身归 root。后者配置上做了 uid 映射，
 * 容器里依然是 root，合并后 doctor 会漏报。
 */
export type SandboxContainerUser =
  | { kind: 'uid'; uid: number; gid: number }
  | { kind: 'root'; reason: 'no-uid-mapping' | 'workspace-owned-by-root' }
  | { kind: 'host' }

/** 容器资源上限。宿主后端省略这一项表示无容器限额，不要用 0 表示。 */
export interface SandboxResourceLimits {
  cpus: number
  memory: string
  pids: number
}

/**
 * 这一档实际隔离了什么（security.md §3.3 覆盖率声明的结构化版本）。
 *
 * 只描述事实，不描述意图。宿主执行就报 `network: inherit`、`containerUser: host`，
 * 不能因为配置里想隔离就写成 none。
 */
export interface SandboxIsolationFacts {
  /** 与 `SandboxBackend.id` 一致。 */
  backend: string
  /** 容器镜像；宿主/轻档没有这一项。 */
  image?: string
  /** 工作区在容器里的挂载（`宿主路径:/workspace:rw`）；宿主档报工作区根。 */
  mount: string
  network: 'none' | 'bridge' | 'inherit'
  containerUser: SandboxContainerUser
  /** 容器资源上限；宿主后端省略。 */
  limits?: SandboxResourceLimits
  /** 这一档的补充说明（例如分层沙箱的宿主 Git 轻档）。 */
  note?: string
}

export interface SandboxBackend {
  readonly id: string
  readonly capabilities: SandboxCapabilities
  /** 省略 `networkProfile` 时的默认档位，由能力决定。 */
  readonly defaultNetworkProfile: NetworkProfile
  /** 后端是否真的可用（Docker 在不在、bubblewrap 装没装）。 */
  isAvailable(): Promise<boolean>
  /**
   * 这一档实际隔离了什么的纯数据描述，不探测 daemon，不启容器。
   *
   * doctor 与交付报告要回答"是否被隔离"，起容器自证太慢，
   * 无 Docker 的机器上还会让自检失败。省略表示该后端无法自述，调用方回落到 `coverage` 文本。
   */
  describeIsolation?(): Promise<SandboxIsolationFacts>
  /**
   * 执行命令。后端不可用时必须抛 SANDBOX_UNAVAILABLE，由调用方决定是否 fail-closed。
   *
   * 入参允许省略 `args` / `networkProfile` 等默认项，默认值由各后端按自身能力补齐，
   * 分层沙箱才能识别出调用方没指定网络档位。
   */
  exec(
    request: CommandRequestInput,
    signal?: AbortSignal,
    options?: { onOutput?: (chunk: CommandOutputChunk) => void },
  ): Promise<CommandResult>
}

export interface SandboxProbeResult {
  available: boolean
  backend: string
  reason?: string
}
