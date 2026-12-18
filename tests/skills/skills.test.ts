/**
 * 技能多根加载与内容指纹（ADR 2026-12-11 · 决策 4）。
 *
 * 这些用例守的是三件事：
 * 1. 优先级：project > user > MOD_AGENT_SKILLS_DIR > plugin，先到先得；
 * 2. 影子：同名但内容不同必须留告警，内容相同则静默去重；
 * 3. 指纹：正文变了指纹就得变，否则"读到的是哪一版"无从追溯。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  createProjectSkillTool,
  discoverProjectSkills,
  discoverSkills,
  resolveSkillRoots,
  type SkillRoot,
} from '../../src/skills/loader'
import { createTempWorkspace } from '../helpers'

function skill(name: string, body: string, description = `${name} skill`): string {
  return ['---', `name: ${name}`, `description: ${description}`, '---', '', body, ''].join('\n')
}

async function writeSkill(dir: string, name: string, content: string): Promise<void> {
  const target = path.join(dir, name)
  await fs.mkdir(target, { recursive: true })
  await fs.writeFile(path.join(target, 'SKILL.md'), content, 'utf8')
}

describe('skills: 多根解析', () => {
  it('根目录按优先级排列，MOD_AGENT_SKILLS_DIR 支持多路径', () => {
    const roots = resolveSkillRoots({
      workspaceRoot: '/repo',
      homeDir: '/home/me',
      env: { MOD_AGENT_SKILLS_DIR: ['/shared/a', '/shared/b'].join(path.delimiter) },
      pluginRoots: [{ name: 'team', path: '/plugins/team/skills' }],
    })
    expect(roots.map((root) => root.label)).toEqual([
      'project',
      'user',
      'MOD_AGENT_SKILLS_DIR',
      'MOD_AGENT_SKILLS_DIR',
      'plugin:team',
    ])
    expect(roots[0]?.path).toBe(path.resolve('/repo/.mod/skills'))
    expect(roots[2]?.path).toBe(path.resolve('/shared/a'))
  })

  it('项目根覆盖用户根：内容不同记影子告警，内容相同静默去重', async () => {
    const project = await createTempWorkspace('mod-skills-p-')
    const user = await createTempWorkspace('mod-skills-u-')
    try {
      await writeSkill(path.join(project.root, 'a'), 'release', skill('release', 'PROJECT BODY'))
      await writeSkill(path.join(user.root, 'a'), 'release', skill('release', 'USER BODY'))
      await writeSkill(path.join(project.root, 'a'), 'ci', skill('ci', 'SAME'))
      await writeSkill(path.join(user.root, 'a'), 'ci', skill('ci', 'SAME'))

      const roots: SkillRoot[] = [
        { kind: 'project', label: 'project', path: path.join(project.root, 'a') },
        { kind: 'user', label: 'user', path: path.join(user.root, 'a') },
      ]
      const discovery = await discoverSkills(roots)

      expect(discovery.skills.map((item) => item.name)).toEqual(['ci', 'release'])
      const release = discovery.skills.find((item) => item.name === 'release')
      expect(release?.body).toContain('PROJECT BODY')
      expect(release?.source).toBe('project')

      const releaseShadow = discovery.shadowed.find((item) => item.name === 'release')
      expect(releaseShadow).toMatchObject({
        winner: 'project',
        shadowed: 'user',
        sameContent: false,
      })
      const ciShadow = discovery.shadowed.find((item) => item.name === 'ci')
      expect(ciShadow?.sameContent).toBe(true)
    } finally {
      await project.cleanup()
      await user.cleanup()
    }
  })

  it('指纹随正文变化：改一个字指纹就不同', async () => {
    const ws = await createTempWorkspace()
    try {
      const dir = path.join(ws.root, 'a')
      await writeSkill(dir, 'release', skill('release', 'BODY v1'))
      const first = await discoverSkills([{ kind: 'project', label: 'project', path: dir }])
      await writeSkill(dir, 'release', skill('release', 'BODY v2'))
      const second = await discoverSkills([{ kind: 'project', label: 'project', path: dir }])
      expect(first.skills[0]?.fingerprint).toMatch(/^[0-9a-f]{16}$/u)
      expect(first.skills[0]?.fingerprint).not.toBe(second.skills[0]?.fingerprint)
    } finally {
      await ws.cleanup()
    }
  })
})

describe('skills: 工具结果带来源与指纹', () => {
  it('读到的正文重新计算指纹，来源写进描述与结果', async () => {
    const ws = await createTempWorkspace()
    try {
      const dir = path.join(ws.root, 'a')
      await writeSkill(dir, 'release', skill('release', 'BODY v1'))
      const [found] = await discoverSkills([{ kind: 'user', label: 'user', path: dir }]).then(
        (discovery) => discovery.skills,
      )
      expect(found).toBeDefined()

      const tool = createProjectSkillTool(found!)
      expect(tool.description).toContain('from the user-level ~/.mod/skills')

      const before = (await tool.execute({}, {} as never)) as { fingerprint: string }
      await writeSkill(dir, 'release', skill('release', 'BODY v2'))
      const after = (await tool.execute({}, {} as never)) as {
        fingerprint: string
        source: string
      }
      expect(after.source).toBe('user')
      expect(after.fingerprint).not.toBe(before.fingerprint)
    } finally {
      await ws.cleanup()
    }
  })

  it('兼容入口仍只扫工作区的 .mod/skills', async () => {
    const ws = await createTempWorkspace()
    try {
      await writeSkill(path.join(ws.root, '.mod', 'skills'), 'release', skill('release', 'BODY'))
      const skills = await discoverProjectSkills(ws.root)
      expect(skills.map((item) => item.name)).toEqual(['release'])
      expect(skills[0]?.source).toBe('project')
    } finally {
      await ws.cleanup()
    }
  })

  it('无 frontmatter 时 description 取正文首个有效行；缺 description 时回退正文，空正文回退目录名', async () => {
    const ws = await createTempWorkspace()
    try {
      const root = path.join(ws.root, 'a')
      const writeRaw = async (dirName: string, content: string): Promise<void> => {
        const target = path.join(root, dirName)
        await fs.mkdir(target, { recursive: true })
        await fs.writeFile(path.join(target, 'SKILL.md'), content, 'utf8')
      }
      await writeRaw('plain', '\n# 标题行\n\n真正的描述行\n第二行\n')
      await writeRaw(
        'with-fm',
        ['---', 'name: fm-only', '---', '', '## 小标题', '', '正文描述', ''].join('\n'),
      )
      await writeRaw('heading-only', '\n# 只有标题\n')

      const discovery = await discoverSkills([{ kind: 'project', label: 'project', path: root }])
      const byName = new Map(discovery.skills.map((item) => [item.name, item]))
      expect(byName.get('plain')?.description).toBe('真正的描述行')
      expect(byName.get('fm-only')?.description).toBe('正文描述')
      expect(byName.get('heading-only')?.description).toBe('heading-only')
    } finally {
      await ws.cleanup()
    }
  })
})
