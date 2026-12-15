import { defineConfig } from 'vitepress'

// GitHub 项目页部署在子路径 /mod-agent/ 下；本地 dev 服务器仍用根路径 /。
// VitePress 会自动给 themeConfig.logo 等主题资源加 base 前缀，
// 但 head 里的 <link> 是原样注入，需要手动拼 base。
const base = process.env.NODE_ENV === 'production' ? '/mod-agent/' : '/'

export default defineConfig({
  base,
  title: 'mod-agent',
  description: 'AI Coding Agent 设计文档',
  lang: 'zh-CN',
  lastUpdated: true,
  // audit/ 是仓库档案（带日期的 ADR / 评审 / 审计），不是站点内容：
  // 它们按当时基线写成、后续不回改，发布成网页会与正文的"当前结论"混淆。
  // 因此排除出构建，正文里引用时一律用 GitHub 绝对链接（见 docs/index.md「评审存档」）。
  srcExclude: ['audit/**'],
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
  ],
  themeConfig: {
    logo: '/logo.svg',
    search: { provider: 'local' },
    outline: { level: [2, 3], label: '本页目录' },
    docFooter: { prev: '上一篇', next: '下一篇' },
    returnToTopLabel: '返回顶部',
    sidebar: [
      { text: '01 · 首页', link: '/' },
      { text: '02 · 目标与边界', link: '/overview' },
      { text: '03 · 使用说明', link: '/usage' },
      { text: '04 · 项目记忆', link: '/project-memory' },
      { text: '05 · 领域调研', link: '/research' },
      { text: '06 · Coding Agent 全景图鉴', link: '/coding-agents' },
      { text: '07 · Claude Code 实战教程', link: '/claude-code-guide' },
      { text: '08 · 总体架构', link: '/architecture' },
      { text: '09 · 分层契约', link: '/architecture-layers' },
      { text: '10 · 运行时状态机', link: '/agent-loop' },
      { text: '11 · 代码库与上下文', link: '/context-engineering' },
      { text: '12 · 系统提示词工程', link: '/system-prompt' },
      { text: '13 · 工具系统与扩展', link: '/tools-and-extensions' },
      { text: '14 · 文件编辑与变更', link: '/code-editing' },
      { text: '15 · 验证与子代理', link: '/verification-and-multiagent' },
      { text: '16 · 自治与续跑', link: '/autonomy' },
      { text: '17 · 动态工作流', link: '/dynamic-workflows' },
      { text: '18 · Agent 团队', link: '/agent-teams' },
      { text: '19 · 后台舰队', link: '/background-fleet' },
      { text: '20 · 沙箱与安全', link: '/security' },
      { text: '21 · 事件流与持久化', link: '/data-and-events' },
      { text: '22 · 模型接入', link: '/model-gateway' },
      { text: '23 · 观测与评测', link: '/observability-evaluation' },
      { text: '24 · 路线图', link: '/roadmap' },
      { text: '25 · 开发实现指南', link: '/development-guide' },
      { text: '26 · 参考来源', link: '/references' },
      { text: '27 · 测试指南', link: '/testing-guide' },
      { text: '28 · 代码库地图', link: '/codebase-map' },
      { text: '29 · 技术栈选型', link: '/tech-stack' },
      { text: '30 · 仓库地图', link: '/repo-map' },
    ],
    socialLinks: [{ icon: 'github', link: 'https://github.com/OPQ741/mod-agent' }],
  },
})
