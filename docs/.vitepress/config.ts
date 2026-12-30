import { defineConfig } from 'vitepress'

// GitHub 项目页部署在子路径 /mod-agent/ 下；本地 dev 服务器仍用根路径 /。
// VitePress 会自动给 themeConfig.logo 等主题资源加 base 前缀，
// 但 head 里的 <link> 是原样注入，需要手动拼 base。
const base = process.env.NODE_ENV === 'production' ? '/mod-agent/' : '/'
// GitHub Pages 站点的绝对地址。社交平台的 og:image / twitter:image 要求绝对 URL，
// 不能用带 base 的相对路径，否则抓取器无法解析。
const siteUrl = 'https://opq741.github.io/mod-agent'
const socialPreviewUrl = `${siteUrl}/social-preview.png`

export default defineConfig({
  base,
  title: 'mod-agent',
  description: 'AI Coding Agent 设计文档',
  lang: 'zh-CN',
  lastUpdated: true,
  sitemap: { hostname: `${siteUrl}/` },
  markdown: {
    config(md) {
      const defaultFence = md.renderer.rules.fence
      md.renderer.rules.fence = (tokens, idx, options, env, self) => {
        const token = tokens[idx]
        if (token?.info.trim() === 'mermaid') {
          // VitePress 会把 markdown 编译成 Vue 模板，模板编译器折叠文本节点里的换行，
          // 而 Mermaid 语法依赖换行分隔语句，折叠后整段图会变成一行并解析失败。
          // 因此把原始源码做 URI 编码后放进属性：属性值不参与空白折叠，主题再解码还原。
          const source = encodeURIComponent(token.content.trim())
          return `<div class="mermaid" data-mermaid-source="${source}">${md.utils.escapeHtml(token.content)}</div>\n`
        }
        return defaultFence
          ? defaultFence(tokens, idx, options, env, self)
          : self.renderToken(tokens, idx, options)
      }
    },
  },
  head: [
    // 源文件在 docs/public/favicon.svg，随构建一起产出；head 里的 href 需手动拼 base。
    ['link', { rel: 'icon', type: 'image/svg+xml', href: `${base}favicon.svg` }],
    // 社交预览图（docs/public/social-preview.png，1200x600）。
    // 选 PNG 而非同目录的 SVG：X / Facebook / LinkedIn / Slack / 微信等抓取器不支持 SVG 作为 og:image。
    ['meta', { property: 'og:type', content: 'website' }],
    ['meta', { property: 'og:site_name', content: 'mod-agent' }],
    ['meta', { property: 'og:locale', content: 'zh_CN' }],
    ['meta', { property: 'og:image', content: socialPreviewUrl }],
    ['meta', { property: 'og:image:type', content: 'image/png' }],
    ['meta', { property: 'og:image:width', content: '1200' }],
    ['meta', { property: 'og:image:height', content: '600' }],
    ['meta', { property: 'og:image:alt', content: 'mod-agent — AI Coding Agent CLI' }],
    ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
    ['meta', { name: 'twitter:image', content: socialPreviewUrl }],
  ],
  transformHead({ pageData }) {
    const title = pageData.title ? `${pageData.title} | mod-agent` : 'mod-agent'
    const description = pageData.description || 'AI Coding Agent 设计文档'
    const cleanPath = pageData.relativePath
      .replace(/(^|\/)index\.md$/, '$1')
      .replace(/\.md$/, '.html')
    const url = `${siteUrl}/${cleanPath}`
    return [
      ['link', { rel: 'canonical', href: url }],
      ['meta', { property: 'og:title', content: title }],
      ['meta', { property: 'og:description', content: description }],
      ['meta', { property: 'og:url', content: url }],
      ['meta', { name: 'twitter:title', content: title }],
      ['meta', { name: 'twitter:description', content: description }],
    ]
  },
  themeConfig: {
    logo: '/logo.svg',
    search: { provider: 'local' },
    outline: { level: [2, 3], label: '本页目录' },
    docFooter: { prev: '上一篇', next: '下一篇' },
    returnToTopLabel: '返回顶部',
    // 正文按职责分四个目录（guide/ concepts/ development/ reference/），根下留首页、调研、安全、路线图。
    // 编号全站连续 01–31；改组或改名时同步 docs/index.md 与 docs/public/llms.txt。
    sidebar: [
      {
        text: '入门',
        items: [
          { text: '01 · 首页', link: '/' },
          { text: '02 · 目标与边界', link: '/guide/overview' },
          { text: '03 · 使用说明', link: '/guide/usage' },
          { text: '04 · 项目记忆', link: '/guide/project-memory' },
        ],
      },
      {
        text: '原理与设计',
        items: [
          { text: '05 · 运行时状态机', link: '/concepts/agent-loop' },
          { text: '06 · 代码库与上下文', link: '/concepts/context-engineering' },
          { text: '07 · 系统提示词工程', link: '/concepts/system-prompt' },
          { text: '08 · 工具系统与扩展', link: '/concepts/tools-and-extensions' },
          { text: '09 · 文件编辑与变更', link: '/concepts/code-editing' },
          { text: '10 · 验证与子代理', link: '/concepts/verification-and-multiagent' },
          { text: '11 · 自治与续跑', link: '/concepts/autonomy' },
          { text: '12 · 动态工作流', link: '/concepts/dynamic-workflows' },
          { text: '13 · Agent 团队', link: '/concepts/agent-teams' },
          { text: '14 · 后台舰队', link: '/concepts/background-fleet' },
          { text: '15 · 沙箱与安全', link: '/security' },
          { text: '16 · 事件流与持久化', link: '/concepts/data-and-events' },
          { text: '17 · 模型接入', link: '/concepts/model-gateway' },
          { text: '18 · 观测与评测', link: '/concepts/observability-evaluation' },
        ],
      },
      {
        text: '开发者指南',
        items: [
          { text: '19 · 总体架构', link: '/development/architecture' },
          { text: '20 · 分层契约', link: '/development/architecture-layers' },
          { text: '21 · CLI 输出设计规范', link: '/development/cli-output-spec' },
          { text: '22 · 开发实现指南', link: '/development/development-guide' },
          { text: '23 · 测试指南', link: '/development/testing-guide' },
          { text: '24 · 代码库地图', link: '/development/codebase-map' },
          { text: '25 · 仓库地图', link: '/development/repo-map' },
        ],
      },
      {
        text: '技术参考',
        items: [
          { text: '26 · 技术栈选型', link: '/reference/tech-stack' },
          { text: '27 · 参考来源', link: '/reference/references' },
          { text: '28 · Coding Agent 全景图鉴', link: '/reference/coding-agents' },
          { text: '29 · Claude Code 实战教程', link: '/reference/claude-code-guide' },
        ],
      },
      {
        text: '规划与调研',
        items: [
          { text: '30 · 领域调研', link: '/research' },
          { text: '31 · 路线图', link: '/roadmap' },
        ],
      },
    ],
    socialLinks: [{ icon: 'github', link: 'https://github.com/OPQ741/mod-agent' }],
  },
})
