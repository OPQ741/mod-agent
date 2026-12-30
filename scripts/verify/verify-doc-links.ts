#!/usr/bin/env node
/**
 * 校验 docs/ 下 Markdown 文档的页内/跨页锚点链接与本地图片路径。
 *
 * 为什么需要这个脚本：
 * VitePress 没有使用 GitHub 的 heading slug 算法，而是自带 slugify
 * （数字开头加下划线、标点转横线、NFKD 归一化），markdownlint 的 MD051
 * 会误报这些链接。本脚本按 VitePress 1.x 的真实 slug 规则计算锚点，
 * 校验「#fragment」「./xxx.md#fragment」「/xxx#fragment」三类链接；
 * 同时检查 Markdown 图片引用的本地文件是否存在（VitePress 构建不校验 public/ 路径）。
 *
 * 用法：node scripts/verify/verify-doc-links.ts
 * 退出码：存在失效链接时为 1。
 */

import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fail, ok, paint } from '../lib/term.ts'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const docsRoot = resolve(scriptDir, '..', '..', 'docs')

// ---- 与 VitePress 1.x 完全一致的 slugify 实现 ----
// 来源：vitepress/dist/node chunk 中的 slugify（rControl / rSpecial / rCombining）
// 与 VitePress 源码完全一致，控制字符范围需要显式保留
// eslint-disable-next-line no-control-regex
const rControl = /[\u0000-\u001f]/g
const rSpecial = /[\s~`!@#$%^&*()\-_+=[\]{}|\\;:"'“”‘’<>,.?/]+/g
const rCombining = /[\u0300-\u036f]/g

function vitePressSlugify(str: string): string {
  return str
    .normalize('NFKD')
    .replace(rCombining, '')
    .replace(rControl, '')
    .replace(rSpecial, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^(\d)/, '_$1')
    .toLowerCase()
}

// ---- Markdown 解析辅助 ----

/** 去掉行内代码片段，避免把代码里的内容当链接 */
function stripInlineCode(line: string): string {
  return line.replace(/`[^`]*`/g, '')
}

/**
 * 提取标题纯文本（对应 markdown-it getTokensText 的行为：
 * 只保留 text/code_inline 内容，去掉强调标记与链接语法）
 */
function headingText(raw: string): string {
  return raw
    .replace(/`/g, '') // 行内代码：内容保留、反引号去掉（getTokensText 行为）
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1') // 图片 -> alt
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // 链接 -> 文字
    .replace(/<[^>]+>/g, '') // HTML 标签
    .replace(/\*\*([^*]+)\*\*/g, '$1') // **粗体**
    .replace(/__([^_]+)__/g, '$1') // __粗体__
    .replace(/\*([^*]+)\*/g, '$1') // *斜体*
    .replace(/(^|[^\w])_([^_]+)_(?![\w])/g, '$1$2') // _斜体_（不动词中的下划线）
    .replace(/~~([^~]+)~~/g, '$1') // ~~删除线~~
    .trim()
}

/** 收集一个文档内的全部标题 slug（含重复标题的 -1/-2 后缀） */
function collectSlugs(lines: readonly string[]): Set<string> {
  const slugs = new Set<string>()
  const used = new Map<string, number>()
  let inFence = false
  let fenceMarker = ''

  for (const line of lines) {
    const fenceMatch = /^(\s*)(`{3,}|~{3,})/.exec(line)
    if (fenceMatch) {
      const marker = (fenceMatch[2] ?? '')[0] ?? ''
      if (!inFence) {
        inFence = true
        fenceMarker = marker
      } else if (marker === fenceMarker) {
        inFence = false
        fenceMarker = ''
      }
      continue
    }
    if (inFence) continue

    const m = /^#{1,6}\s+(.+?)\s*$/.exec(line)
    if (!m) continue

    const title = m[1] ?? ''
    // 支持显式锚点 {#custom-id}
    const explicit = /\{#([^}]+)\}\s*$/.exec(title)
    const slug = explicit ? (explicit[1] ?? '') : vitePressSlugify(headingText(title))
    let finalSlug = slug
    // 与 markdown-it-anchor 的 uniqueSlugStartIndex=1 行为一致
    if (used.has(slug)) {
      const i = used.get(slug) ?? 1
      finalSlug = `${slug}-${i}`
      used.set(slug, i + 1)
    } else {
      used.set(slug, 1)
    }
    slugs.add(finalSlug)
  }
  return slugs
}

/** 待校验的链接条目。 */
interface DocLink {
  line: number
  url: string
  text: string
}

const LINK_RE = /(?<!!)\[(?<text>[^\]]*)\]\(<?(?<url>[^)>\s]+)(?:\s+["'][^"']*["'])?>?\)/g
const IMAGE_RE = /!\[(?<alt>[^\]]*)\]\(<?(?<url>[^)>\s]+)(?:\s+["'][^"']*["'])?>?\)/g

/** 待校验的本地图片条目。 */
interface DocImage {
  line: number
  url: string
  alt: string
}

/** 提取文件中引用的图片（排除代码块、行内代码） */
function collectImages(lines: readonly string[]): DocImage[] {
  const images: DocImage[] = []
  let inFence = false
  let fenceMarker = ''

  lines.forEach((line: string, idx: number) => {
    const fenceMatch = /^(\s*)(`{3,}|~{3,})/.exec(line)
    if (fenceMatch) {
      const marker = (fenceMatch[2] ?? '')[0] ?? ''
      if (!inFence) {
        inFence = true
        fenceMarker = marker
      } else if (marker === fenceMarker) {
        inFence = false
        fenceMarker = ''
      }
      return
    }
    if (inFence) return

    const content = stripInlineCode(line)
    let m: RegExpExecArray | null
    while ((m = IMAGE_RE.exec(content)) !== null) {
      images.push({
        line: idx + 1,
        url: m.groups?.['url'] ?? '',
        alt: m.groups?.['alt'] ?? '',
      })
    }
  })
  return images
}

/** 提取文件中需要校验的链接（排除代码块、行内代码、外部协议） */
function collectLinks(lines: readonly string[]): DocLink[] {
  const links: DocLink[] = []
  let inFence = false
  let fenceMarker = ''

  lines.forEach((line: string, idx: number) => {
    const fenceMatch = /^(\s*)(`{3,}|~{3,})/.exec(line)
    if (fenceMatch) {
      const marker = (fenceMatch[2] ?? '')[0] ?? ''
      if (!inFence) {
        inFence = true
        fenceMarker = marker
      } else if (marker === fenceMarker) {
        inFence = false
        fenceMarker = ''
      }
      return
    }
    if (inFence) return

    const content = stripInlineCode(line)
    let m: RegExpExecArray | null
    while ((m = LINK_RE.exec(content)) !== null) {
      links.push({
        line: idx + 1,
        url: m.groups?.['url'] ?? '',
        text: m.groups?.['text'] ?? '',
      })
    }
  })
  return links
}

function walkMd(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'cache' || name === 'dist') continue
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) out.push(...walkMd(full))
    else if (name.endsWith('.md')) out.push(full)
  }
  return out.sort()
}

// VitePress 的「整洁链接」：/foo -> docs/foo.md，/foo/ -> docs/foo/index.md
function resolvePage(base: string, fromFile: string): string | null {
  if (base.startsWith('/')) {
    const clean = base.slice(1)
    const candidates = [
      join(docsRoot, `${clean}.md`),
      join(docsRoot, clean, 'index.md'),
      join(docsRoot, clean),
    ]
    return candidates.find((p) => existsSync(p)) ?? null
  }
  const rel = base.startsWith('./') || base.startsWith('../') ? base : `./${base}`
  const target = resolve(dirname(fromFile), rel)
  const candidates = [
    target,
    target.endsWith('.md') ? target : `${target}.md`,
    join(target, 'index.md'),
  ]
  return candidates.find((p) => existsSync(p) && statSync(p).isFile()) ?? null
}

// 本地图片：VitePress 里 `/foo.png` 指向 docs/public/foo.png（也兼容站点根下其它文件），
// 相对路径按当前文档所在目录解析；URL 解码后再落盘检查。
function resolveLocalImage(url: string, fromFile: string): string | null {
  const cleanRaw = (url.split('#')[0] ?? '').split('?')[0] ?? ''
  if (!cleanRaw) return null
  let clean = cleanRaw
  try {
    clean = decodeURIComponent(cleanRaw)
  } catch {
    // 非法转义保持原样，交给存在性检查报错
  }
  const candidates = clean.startsWith('/')
    ? [join(docsRoot, 'public', clean.slice(1)), join(docsRoot, clean.slice(1))]
    : [resolve(dirname(fromFile), clean)]
  return candidates.find((p) => existsSync(p) && statSync(p).isFile()) ?? null
}

// ---- 主流程 ----
const files = walkMd(docsRoot)
const slugCache = new Map<string, Set<string>>()
const getSlugs = (file: string): Set<string> => {
  const cached = slugCache.get(file)
  if (cached) return cached
  const slugs = collectSlugs(readFileSync(file, 'utf8').split(/\r?\n/))
  slugCache.set(file, slugs)
  return slugs
}

const errors: string[] = []
const EXTERNAL = /^(https?:|mailto:|tel:|vscode:|#$)/

for (const file of files) {
  const rel = file.replace(docsRoot, 'docs').replace(/\\/g, '/')
  const lines = readFileSync(file, 'utf8').split(/\r?\n/)
  for (const image of collectImages(lines)) {
    if (EXTERNAL.test(image.url) || /^data:/i.test(image.url)) continue
    if (!resolveLocalImage(image.url, file)) {
      errors.push(`${rel}:${image.line} 本地图片不存在 ${image.url}（![${image.alt}]）`)
    }
  }

  for (const link of collectLinks(lines)) {
    const rawUrl = link.url
    if (EXTERNAL.test(rawUrl)) continue
    if (/\.(png|jpe?g|gif|svg|webp|ico|pdf|zip)$/i.test(rawUrl)) continue

    const hashIdx = rawUrl.indexOf('#')
    const base = hashIdx === -1 ? rawUrl : rawUrl.slice(0, hashIdx)
    const fragment = hashIdx === -1 ? '' : decodeURIComponent(rawUrl.slice(hashIdx + 1))

    if (!base) {
      // 纯页内锚点
      if (fragment && !getSlugs(file).has(fragment)) {
        errors.push(`${rel}:${link.line} 页内锚点不存在 #${fragment}（[${link.text}]）`)
      }
      continue
    }

    const targetFile = resolvePage(base, file)
    if (!targetFile) {
      errors.push(`${rel}:${link.line} 目标页面不存在 ${base}（[${link.text}]）`)
      continue
    }
    if (fragment && !getSlugs(targetFile).has(fragment)) {
      const targetRel = targetFile.replace(docsRoot, 'docs').replace(/\\/g, '/')
      errors.push(`${rel}:${link.line} 锚点不存在于 ${targetRel}：#${fragment}（[${link.text}]）`)
    }
  }
}

if (errors.length > 0) {
  console.error(`\n${paint.red(`发现 ${errors.length} 个失效链接：`)}\n`)
  for (const e of errors) console.error(`  ${fail(e)}`)
  process.exit(1)
}

console.log(ok(`文档链接检查通过 · ${files.length} 个文档，无断链或失效锚点`))
