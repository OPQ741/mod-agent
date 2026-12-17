# mod-agent · 统一入口
#
# 目的：给人类协作者与 AI 编码代理一个跨语言的单一命令面，
# 目标与 package.json scripts 保持一一对应，实际执行仍走 pnpm（唯一包管理器）。
# 常用目标速查：
#   make install        首次拉仓后一次性装依赖与 Git 钩子
#   make docs           本地预览文档站（VitePress，默认 http://localhost:5173）
#   make docs-build     构建静态产物到 docs/.vitepress/dist
#   make lint           全量校验（ESLint + markdownlint + 链接 + AI 入口 + Prettier）
#   make lint-fix       自动修复格式与 lint 问题
#   make typecheck      TypeScript 严格模式类型检查
#   make links          校验 docs/ 页内 / 跨页链接
#   make format-check   仅检查格式
#   make check          lint + typecheck（CI 会跑的最小子集）

.PHONY: help install docs docs-build lint lint-fix format format-check typecheck links check

help:
	@node -e "const l=require('fs').readFileSync('Makefile','utf8').split(/\r?\n/);for(const s of l){if(!s.startsWith('#'))break;console.log(s.replace(/^# ?/,''))}"

install:
	pnpm install --frozen-lockfile

docs:
	pnpm run docs

docs-build:
	pnpm run docs:build

lint:
	pnpm run lint

lint-fix:
	pnpm run lint:fix

format:
	pnpm run format

format-check:
	pnpm run format:check

typecheck:
	pnpm run typecheck

links:
	pnpm run lint:links

check: lint typecheck