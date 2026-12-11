# mod-agent 的沙箱镜像（ADR 2026-12-11 · 决策 3）。
#
# 这是**给 `sandbox.backend: docker` 用的容器环境**，不是 CLI 自身的发布物：
# CLI 以 npm 包分发，容器里跑的是被 Agent 调起的项目命令（npm test、pytest、make …）。
#
# 为什么需要自定义镜像而不是直接 `node:22-alpine`：
# - musl 装不了带原生扩展的依赖，glibc 版才有 `build-essential` 的用武之地；
# - `git` / `ripgrep` 是 mod-agent 自己的工具链依赖（`repo.git_status`、
#   `repo.search_text` 的 rg 快速路径），官方 node 镜像里都没有；
# - 固定一套"命令能跑起来"的最小集合，比让用户逐个项目自己拼镜像便宜。
#
# 用显式配置启用：`settings.sandbox.image: ghcr.io/opq741/mod-agent/sandbox:latest`

# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim

LABEL org.opencontainers.image.title="mod-agent sandbox" \
      org.opencontainers.image.description="Sandbox runtime image for mod-agent command execution (node, git, ripgrep)" \
      org.opencontainers.image.source="https://github.com/opq741/mod-agent" \
      org.opencontainers.image.licenses="MIT"

ENV DEBIAN_FRONTEND=noninteractive \
    CI=1 \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false

# 一层装完再清 apt 列表：镜像体积是沙箱启动时间的一部分
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        git \
        ripgrep \
        python3 \
        make \
        g++ \
    && rm -rf /var/lib/apt/lists/*

# 沙箱用 `--user <工作区属主 uid:gid>` 起容器，镜像内的用户只决定"没传 --user 时是谁"
USER node

# 工作区由 `docker run -v <workspace>:/workspace` 挂进来
WORKDIR /workspace

# 默认命令只用来占位：真正的命令由 DockerBackend 拼在镜像名之后
CMD ["bash"]
