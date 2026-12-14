/**
 * 沙箱后端抽象（security.md §3 / architecture.md「沙箱 / 运行时抽象」）。
 *
 * 单进程 CLI 也先把"执行内核"与"交互界面"用清晰边界隔开，将来加远程 agent
 * 或云端长任务时不用改内核。
 */

import type {
  CommandOutputChunk,
  CommandRequestInput,
  CommandResult,
  NetworkProfile,
} from '../shared/contracts'

/**
 * 后端**实际具备**的隔离能力。
 *
 * 存在的意义是让"能不能断网"变成一个可查询的事实，而不是靠后端的错误码去猜：
 * 受限子进程后端做不到网络隔离，任何"默认 none"都只能是意图拦截；
 * 调用方据此决定默认档位与是否允许 `none`。
 */
export interface SandboxCapabilities {
  /** 能否真正阻断网络出口（不是"看起来要联网就拒绝"的启发式）。 */
  networkIsolation: boolean
  /** 能否限制文件系统可见性（只有授权工作区可见/可写）。 */
  filesystemIsolation: boolean
}

/**
 * 命令在容器/宿主里以谁的身份运行。
 *
 * `root` 单独成一支而不是并进 `uid`：Windows 宿主拿不到工作区属主，`--user` 缺失时
 * 容器内就是 root。这是**已知且可接受**的降级（文件系统隔离、掉能力、no-new-privileges
 * 仍然生效），但它必须能被 doctor 与交付报告直接读出来，不能只写在代码注释里。
 */
/**
 * 容器里实际以哪个用户身份跑。
 *
 * 两种 `root` 原因必须分开：`no-uid-mapping` 是宿主平台拿不到属主（win32），
 * `workspace-owned-by-root` 是工作区本身就归 root（宿主以 root 运行）。后者配置
 * 上"看起来"做了 uid 映射，但容器里依然是 root —— 合并成一种会让 doctor 漏报警。
 */
export type SandboxContainerUser =
  | { kind: 'uid'; uid: number; gid: number }
  | { kind: 'root'; reason: 'no-uid-mapping' | 'workspace-owned-by-root' }
  | { kind: 'host' }

/** 容器资源上限。宿主后端没有这一项 —— 省略即"无容器限额"，不要用 0 表示。 */
export interface SandboxResourceLimits {
  cpus: number
  memory: string
  pids: number
}

/**
 * 这一档**实际**隔离了什么（security.md §3.3 覆盖率声明的结构化版本）。
 *
 * 纪律：只描述事实，不描述意图。宿主执行就报 `network: inherit`、`containerUser: host`，
 * 不许因为"配置里想隔离"就写成 none —— 那正是这条声明要防的自我安慰。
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
   * 这一档"实际隔离了什么"的纯数据描述：**不探测 daemon、不启容器**。
   *
   * doctor 与交付报告要回答"我到底被隔离了没有"，为此起一个容器去自证是不可接受的
   * （慢、还可能在无 Docker 的机器上把自检变成失败）。省略表示该后端无法自述，
   * 此时调用方只能回落到 `coverage` 文本。
   */
  describeIsolation?(): Promise<SandboxIsolationFacts>
  /**
   * 执行命令。后端不可用时必须抛 SANDBOX_UNAVAILABLE，由调用方决定是否 fail-closed。
   *
   * 入参允许省略 `args` / `networkProfile` 等默认项：**默认值由各后端按自己的能力补齐**，
   * 这样分层沙箱才能看见"调用方根本没指定网络档位"这一事实。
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
