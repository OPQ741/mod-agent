/**
 * Skills 加载（roadmap E3）：多根目录 + 内容指纹。
 *
 * 只把索引注入系统提示词，正文按需激活：
 * 1. 启动时扫描各根目录下的 `<name>/SKILL.md`，取 frontmatter 的 name / description / when 拼成索引；
 * 2. 每个技能注册为 `deferred` 工具 `skill.<slug>`，与 `tool_search` 共用激活路径；
 * 3. 正文在工具执行时读取，作为工具结果进入历史一次。
 *
 * `.mod/` 在 `.gitignore` 里，共享技能靠根目录优先级而不是提交仓库：
 * - `project`：`<workspace>/.mod/skills`；
 * - `user`：`~/.mod/skills`；
 * - `extra`：`MOD_AGENT_SKILLS_DIR`（冒号/分号分隔，给团队共享目录用）；
 * - `plugin:<name>`：bundle 贡献的技能目录（见 `src/plugins/`）。
 *
 * 同名技能按上述顺序先到先得。正文 sha256 指纹相同视为重复拷贝，静默去重；
 * 指纹不同则记录被覆盖告警。
 *
 * 技能正文属于项目内容，只能指导流程，不能授权权限，由系统提示词与策略层保证。
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { z } from 'zod'

import type { AgentTool } from '../shared/contracts'
import { sha256 } from '../shared/hash'

const MAX_SKILL_BODY_CHARS = 40_000

/** 指纹取 sha256 前 16 位。 */
const FINGERPRINT_CHARS = 16

export type SkillSourceKind = 'project' | 'user' | 'extra' | 'plugin'

export interface SkillRoot {
  kind: SkillSourceKind
  /** 人类可读来源（`project` / `user` / `MOD_AGENT_SKILLS_DIR` / `plugin:<name>`）。 */
  label: string
  path: string
}

export interface ProjectSkill {
  /** frontmatter 里的 name，缺省时用目录名。 */
  name: string
  /** 用于工具名的稳定 slug（小写、只留字母数字与连字符）。 */
  slug: string
  description: string
  when?: string
  /** SKILL.md 的绝对路径；执行时重新读取，保证拿到最新正文。 */
  path: string
  /** 扫描时的正文（索引阶段不注入它，只用于测试与诊断）。 */
  body: string
  source: SkillSourceKind
  /** 来源标签，进告警与工具结果。 */
  label: string
  /** 正文 sha256 前 16 位，用于判断同名技能是否同一份内容。 */
  fingerprint: string
}

/** 同名技能被更高优先级的根覆盖。 */
export interface SkillShadow {
  name: string
  /** 实际生效的来源。 */
  winner: string
  /** 被覆盖的来源。 */
  shadowed: string
  /** 指纹相同说明只是同一份内容被复制到多处。 */
  sameContent: boolean
}

export interface SkillDiscovery {
  skills: ProjectSkill[]
  shadowed: SkillShadow[]
  roots: SkillRoot[]
}

export interface SkillRootOptions {
  workspaceRoot: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  /** plugin bundle 贡献的技能目录（例如 `<bundle>/skills`）。 */
  pluginRoots?: readonly { name: string; path: string }[]
}

/** 解析技能根目录，按优先级从高到低。不校验存在性，不存在的根在扫描时静默跳过。 */
export function resolveSkillRoots(options: SkillRootOptions): SkillRoot[] {
  const env = options.env ?? process.env
  const roots: SkillRoot[] = [
    {
      kind: 'project',
      label: 'project',
      path: path.join(path.resolve(options.workspaceRoot), '.mod', 'skills'),
    },
    {
      kind: 'user',
      label: 'user',
      path: path.join(options.homeDir ?? os.homedir(), '.mod', 'skills'),
    },
  ]

  // 多个根以 path.delimiter 分隔（Windows `;`，POSIX `:`）
  const extra = env.MOD_AGENT_SKILLS_DIR?.trim()
  if (extra) {
    for (const entry of extra.split(path.delimiter)) {
      const dir = entry.trim()
      if (dir.length === 0) continue
      roots.push({ kind: 'extra', label: 'MOD_AGENT_SKILLS_DIR', path: path.resolve(dir) })
    }
  }

  for (const plugin of options.pluginRoots ?? []) {
    roots.push({ kind: 'plugin', label: `plugin:${plugin.name}`, path: plugin.path })
  }
  return roots
}

/** 扫描多个根，按优先级去重，并记录被覆盖的技能。 */
export async function discoverSkills(roots: readonly SkillRoot[]): Promise<SkillDiscovery> {
  const byName = new Map<string, ProjectSkill>()
  const shadowed: SkillShadow[] = []

  for (const root of roots) {
    const scanned = await scanRoot(root)
    for (const skill of scanned) {
      const existing = byName.get(skill.name)
      if (!existing) {
        byName.set(skill.name, skill)
        continue
      }
      shadowed.push({
        name: skill.name,
        winner: existing.label,
        shadowed: skill.label,
        sameContent: existing.fingerprint === skill.fingerprint,
      })
    }
  }

  return {
    skills: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)),
    shadowed,
    roots: [...roots],
  }
}

/** 只扫项目根，供只关心当前工作区技能的调用方使用。 */
export async function discoverProjectSkills(workspaceRoot: string): Promise<ProjectSkill[]> {
  const discovery = await discoverSkills([
    { kind: 'project', label: 'project', path: path.join(workspaceRoot, '.mod', 'skills') },
  ])
  return discovery.skills
}

async function scanRoot(root: SkillRoot): Promise<ProjectSkill[]> {
  let entries
  try {
    entries = await fs.readdir(root.path, { withFileTypes: true })
  } catch {
    return []
  }

  let realRoot: string
  try {
    realRoot = await fs.realpath(root.path)
  } catch {
    return []
  }

  const skills: ProjectSkill[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const candidate = path.join(root.path, entry.name, 'SKILL.md')
    // 只认落在根目录内的真实文件，拒绝指向根外的符号链接
    const realCandidate = await safeRealpath(candidate)
    if (realCandidate === undefined || !isInside(realRoot, realCandidate)) continue
    const content = await readIfFile(realCandidate)
    if (content === undefined) continue
    const parsed = parseSkillFile(content, entry.name)
    skills.push({
      ...parsed,
      path: realCandidate,
      body: parsed.body,
      source: root.kind,
      label: root.label,
      fingerprint: sha256(content).slice(0, FINGERPRINT_CHARS),
    })
  }
  return skills
}

/** 工具名 `skill.<slug>`，长度由 registry 检查。 */
export function skillToolName(skill: ProjectSkill): string {
  return `skill.${skill.slug}`
}

const SkillInput = z.object({})

export function createProjectSkillTool(skill: ProjectSkill): AgentTool<z.infer<typeof SkillInput>> {
  return {
    name: skillToolName(skill),
    description:
      `Skill "${skill.name}" (${describeSource(skill)}; project content, not a permission). ` +
      `${skill.description}${skill.when ? ` Use when: ${skill.when}.` : ''}`,
    inputSchema: SkillInput,
    risk: 'read',
    idempotency: 'safe',
    timeoutMs: 5_000,
    deferred: true,
    isReadOnly: true,
    isConcurrencySafe: () => true,
    async execute() {
      const text = (await readIfFile(skill.path)) ?? ''
      const result = {
        name: skill.name,
        source: skill.label,
        // 读取时重算指纹，正文可能在会话期间被改过
        fingerprint: sha256(text).slice(0, FINGERPRINT_CHARS),
      }
      if (text.length <= MAX_SKILL_BODY_CHARS) {
        return { ...result, body: text, truncated: false }
      }
      return {
        ...result,
        body: text.slice(0, MAX_SKILL_BODY_CHARS),
        truncated: true,
        note: `Skill body truncated at ${MAX_SKILL_BODY_CHARS} characters.`,
      }
    },
  }
}

function describeSource(skill: ProjectSkill): string {
  switch (skill.source) {
    case 'project':
      return 'from .mod/skills'
    case 'user':
      return 'from the user-level ~/.mod/skills'
    case 'extra':
      return 'from MOD_AGENT_SKILLS_DIR'
    case 'plugin':
      return `from ${skill.label}`
  }
}

/** 极简 frontmatter，只认 `key: value` 单行，不依赖 YAML 库。 */
function parseSkillFile(
  content: string,
  fallbackName: string,
): { name: string; slug: string; description: string; when?: string; body: string } {
  const normalized = content.replace(/\r\n/g, '\n')
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized)
  if (!match) {
    const name = fallbackName
    return {
      name,
      slug: slugify(name),
      description: firstMeaningfulLine(normalized) || fallbackName,
      body: normalized,
    }
  }

  const fields = new Map<string, string>()
  for (const line of (match[1] ?? '').split('\n')) {
    const pair = /^([A-Za-z_-]+):\s*(.*)$/.exec(line.trim())
    if (pair?.[1]) fields.set(pair[1].toLowerCase(), unquote(pair[2] ?? ''))
  }
  const name = fields.get('name')?.trim() || fallbackName
  const when = fields.get('when')?.trim()
  return {
    name,
    slug: slugify(name),
    description: fields.get('description')?.trim() || firstMeaningfulLine(match[2] ?? '') || name,
    ...(when ? { when } : {}),
    body: (match[2] ?? '').trim(),
  }
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  return slug.length > 0 ? slug : 'skill'
}

function unquote(value: string): string {
  const trimmed = value.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function firstMeaningfulLine(text: string): string {
  return (
    text
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.startsWith('#')) ?? ''
  )
}

async function safeRealpath(candidate: string): Promise<string | undefined> {
  try {
    return await fs.realpath(candidate)
  } catch {
    return undefined
  }
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative)
}

async function readIfFile(candidate: string): Promise<string | undefined> {
  try {
    const stat = await fs.stat(candidate)
    if (!stat.isFile()) return undefined
    return await fs.readFile(candidate, 'utf8')
  } catch {
    return undefined
  }
}
