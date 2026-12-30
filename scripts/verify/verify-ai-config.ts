#!/usr/bin/env node
/**
 * 校验 AI 编码基建的入口文件与技能目录没有漂移。
 *
 * 为什么需要这个脚本：
 * 仓库对每个工具只放一份"指针"（CLAUDE.md、copilot-instructions.md），手册正文统一在
 * AGENTS.md；技能正文统一在 `.agents/skills/`，`.claude/skills/` 只是短指针。这套结构
 * 的失效方式全是静默的：有人往指针里补两段正文、有人把技能整份复制到别处、有人在入口里
 * 写了个已经改名的 `pnpm run xxx`、有人把包管理器又写回 npm —— 都不会让测试变红，
 * 只会让 agent 下一次读到过期规则。所以在这里把"指针保持是指针"变成 CI 可发现的问题。
 *
 * 检查项：
 * 1. 入口齐全：AGENTS.md / CLAUDE.md / `.agents/skills` / `.claude/skills`；
 * 2. CLAUDE.md 只是指针：含单独一行的 `@AGENTS.md`、行数受限、不出现手册正文的章节标题；
 * 3. `.agents/skills/<name>/SKILL.md` 的 frontmatter 完整，且 `name` 与目录名一致
 *    （loader 按目录名生成 `skill.<slug>`，两者不同名会让 agent 读到别的技能）；
 * 4. `.claude/skills` 与 `.agents/skills` 一一对应：真软链必须指向 `.agents/skills`；
 *    指针模式下每个技能都要有短指针，且指针里点明的目标真实存在；
 * 5. 入口文件里引用的 `pnpm run xxx` 必须存在于 package.json，且不许再出现 `npm run`；
 * 6. `lint` 汇总包含 `lint:ai`，且指向本文件。
 *
 * 用法：node scripts/verify/verify-ai-config.ts
 * 退出码：存在漂移时为 1。
 */

import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ok, paint } from '../lib/term.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts?: unknown }
const scripts: Record<string, unknown> =
  typeof pkg.scripts === 'object' && pkg.scripts !== null && !Array.isArray(pkg.scripts)
    ? (pkg.scripts as Record<string, unknown>)
    : {}
const problems: string[] = []

const CLAUDE_MAX_LINES = 40
const POINTER_MAX_LINES = 20
const SKILL_MAX_CHARS = 20_000
// 这些字符串只应出现在 AGENTS.md 的正文里；出现在指针文件里说明有人在复制手册
const HANDBOOK_SENTINELS = ['任务→入口对照', '硬性边界', '代码阶段的硬约束']

const rel = (p: string): string => relative(root, p).replaceAll('\\', '/')
const fail = (message: string): void => {
  problems.push(message)
}

function readIfFile(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

function listDirs(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

/** 收集目录下所有 Markdown 文件（递归，跳过 node_modules）。 */
function collectMarkdown(dir: string): string[] {
  const found: string[] = []
  if (!existsSync(dir)) return found
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) found.push(...collectMarkdown(full))
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) found.push(full)
  }
  return found
}

/** 围栏代码块里的命令是示例，不参与"命令是否存在"的校验。 */
const stripFencedBlocks = (text: string): string => text.replace(/```[\s\S]*?```/g, '\n')

// ---- 1. 入口齐全 ----
const agentsPath = join(root, 'AGENTS.md')
const claudePath = join(root, 'CLAUDE.md')
const agentSkillsDir = join(root, '.agents', 'skills')
const claudeSkillsDir = join(root, '.claude', 'skills')

if (!existsSync(agentsPath)) fail('缺少 AGENTS.md：所有工具的正文事实源都是它')
const REQUIRED_ENTRIES: ReadonlyArray<readonly [string, string]> = [
  [claudePath, 'Claude Code 只读根目录的 CLAUDE.md'],
  [agentSkillsDir, '团队技能正文应该放在 .agents/skills/<name>/SKILL.md'],
  [claudeSkillsDir, 'Claude Code 的技能入口是 .claude/skills'],
]
for (const [path, hint] of REQUIRED_ENTRIES) {
  if (!existsSync(path)) fail(`缺少 ${rel(path)}：${hint}`)
}

// ---- 2. CLAUDE.md 必须是指针 ----
if (existsSync(claudePath)) {
  const text = readFileSync(claudePath, 'utf8')
  const lineCount = text.split('\n').length
  if (!/^@AGENTS\.md\s*$/m.test(text)) {
    fail('CLAUDE.md 必须用单独一行的 `@AGENTS.md` 引入手册：没有这一行，Claude Code 读不到仓库约定')
  }
  if (lineCount > CLAUDE_MAX_LINES) {
    fail(`CLAUDE.md 有 ${lineCount} 行（上限 ${CLAUDE_MAX_LINES}）：它只是指针，正文写进 AGENTS.md`)
  }
  for (const sentinel of HANDBOOK_SENTINELS) {
    if (text.includes(sentinel)) {
      fail(`CLAUDE.md 出现「${sentinel}」：手册正文被复制到指针里了，删掉并改成 @AGENTS.md 引用`)
    }
  }
  if (/\bnpm (run|ci|install|exec|test)\b/.test(text)) {
    fail('CLAUDE.md 里出现 npm 调用：仓库唯一包管理器是 pnpm')
  }
}

// ---- 3. 技能正文：frontmatter 与目录名一致 ----
const skillNames = existsSync(agentSkillsDir) ? listDirs(agentSkillsDir) : []
if (existsSync(agentSkillsDir) && skillNames.length === 0) {
  fail('.agents/skills 下没有任何技能：技能正文应该放在这里，而不是各工具自己的目录')
}
for (const name of skillNames) {
  const skillPath = join(agentSkillsDir, name, 'SKILL.md')
  const text = readIfFile(skillPath)
  if (text === undefined) {
    fail(`${rel(skillPath)} 不存在：每个技能目录都必须有 SKILL.md`)
    continue
  }
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (!frontmatter) {
    fail(`${rel(skillPath)} 缺少 frontmatter（--- name: ... / description: ... ---）`)
    continue
  }
  const field = (key: string): string | undefined =>
    new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(frontmatter[1] ?? '')?.[1]?.trim()
  const skillName = field('name')
  const description = field('description')
  if (skillName !== name) {
    fail(
      `${rel(skillPath)} 的 name 是 ${String(skillName)}，与目录名 ${name} 不一致：` +
        'loader 按目录名生成 skill.<slug>',
    )
  }
  if (!description) {
    fail(`${rel(skillPath)} 缺少 description：它决定 agent 什么时候加载这个技能`)
  }
  if (text.length > SKILL_MAX_CHARS) {
    fail(
      `${rel(skillPath)} 有 ${text.length} 字符（上限 ${SKILL_MAX_CHARS}）：loader 会截断正文，拆成多个技能`,
    )
  }
}

// ---- 4. .claude/skills 与 .agents/skills 一一对应 ----
if (existsSync(claudeSkillsDir) && existsSync(agentSkillsDir)) {
  const isSymlink = lstatSync(claudeSkillsDir).isSymbolicLink()
  if (isSymlink) {
    const target = realpathSync(claudeSkillsDir)
    if (target !== realpathSync(agentSkillsDir)) {
      fail(`.claude/skills 软链指向 ${rel(target)}，应指向 .agents/skills`)
    }
  } else {
    // 指针模式：Windows 无 Developer Mode 或 core.symlinks=false 时的默认形态
    for (const name of skillNames) {
      const pointerPath = join(claudeSkillsDir, name, 'SKILL.md')
      const text = readIfFile(pointerPath)
      if (text === undefined) {
        fail(`缺少 ${rel(pointerPath)}：Claude Code 看不到技能 ${name}`)
        continue
      }
      const lineCount = text.split('\n').length
      if (lineCount > POINTER_MAX_LINES) {
        fail(
          `${rel(pointerPath)} 有 ${lineCount} 行（上限 ${POINTER_MAX_LINES}）：它只能是指针，正文放 .agents/skills`,
        )
      }
      if (!text.includes(`.agents/skills/${name}/SKILL.md`)) {
        fail(`${rel(pointerPath)} 没有点明目标 .agents/skills/${name}/SKILL.md`)
      }
      if (!/^---\r?\n[\s\S]*?^description:/m.test(text)) {
        fail(`${rel(pointerPath)} 缺少带 description 的 frontmatter：Claude Code 靠它决定是否加载`)
      }
    }
    for (const name of listDirs(claudeSkillsDir)) {
      if (!skillNames.includes(name)) {
        fail(
          `.claude/skills/${name} 在 .agents/skills 里没有对应技能：技能只在 .agents 维护，不要在这里新增`,
        )
      }
    }
  }
}

// ---- 5. 入口文件里的命令必须真实存在，且不许回到 npm ----
const entryFiles = [agentsPath, claudePath]
for (const dir of [agentSkillsDir, claudeSkillsDir, join(root, '.github', 'instructions')]) {
  if (existsSync(dir)) entryFiles.push(...collectMarkdown(dir))
}
for (const extra of [
  join(root, '.github', 'copilot-instructions.md'),
  join(root, '.github', 'pull_request_template.md'),
]) {
  if (existsSync(extra)) entryFiles.push(extra)
}

for (const file of entryFiles) {
  const text = readIfFile(file)
  if (text === undefined) continue
  const body = stripFencedBlocks(text)
  for (const match of body.matchAll(/\bpnpm run ([\w:-]+)/g)) {
    const scriptName = match[1] ?? ''
    if (!(scriptName in scripts)) {
      fail(`${rel(file)} 引用了 \`pnpm run ${scriptName}\`，但 package.json 里没有这个脚本`)
    }
  }
  if (/\bnpm (run|ci|install|exec|test)\b/.test(body)) {
    fail(`${rel(file)} 里出现 npm 调用：仓库统一 pnpm（npm / yarn 会被 preinstall 守卫拦下）`)
  }
}

// ---- 6. lint 汇总必须包含 lint:ai ----
if (scripts['lint:ai'] !== 'node scripts/verify/verify-ai-config.ts') {
  fail('package.json 的 lint:ai 必须指向 scripts/verify/verify-ai-config.ts')
}
if (typeof scripts.lint !== 'string' || !scripts.lint.includes('lint:ai')) {
  fail('lint 汇总脚本没有包含 lint:ai：新增校验不挂进 lint 就等于没有')
}

// ---- 7. 新入口要在手册里登记，否则没人知道它存在 ----
if (existsSync(agentsPath)) {
  const agents = readFileSync(agentsPath, 'utf8')
  for (const token of ['CLAUDE.md', '.agents/skills']) {
    if (!agents.includes(token)) {
      fail(`AGENTS.md 没有提到 ${token}：新增的 AI 入口要在手册的参考一节登记`)
    }
  }
}

if (problems.length > 0) {
  console.error(`\n${paint.red(`AI 入口检查未通过，${problems.length} 处需要处理：`)}\n`)
  for (const problem of problems) console.error(`  ${paint.red('✗')} ${problem}`)
  process.exit(1)
}

console.log(ok(`AI 入口一致 · ${skillNames.length} 个技能已对齐，入口命令有效`))
