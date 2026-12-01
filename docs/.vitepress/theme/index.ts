import DefaultTheme from "vitepress/theme"
import { useData, useRoute, type Theme } from "vitepress"
import { nextTick, onMounted, watch } from "vue"
import "./mermaid-zoom.css"

/**
 * 读取 config.mts 写进属性的 URIs 编码源码。
 * 直接读 textContent 不可靠：模板编译会把换行折成空格，Mermaid 就会按一行解析失败。
 */
function mermaidSource(node: HTMLElement): string {
  const encoded = node.dataset.mermaidSource
  if (encoded === undefined) return node.textContent ?? ""
  try {
    return decodeURIComponent(encoded)
  } catch {
    return node.textContent ?? ""
  }
}

async function renderMermaid(isDark: boolean): Promise<void> {
  await nextTick()
  const nodes = Array.from(document.querySelectorAll<HTMLElement>(".mermaid"))
  if (nodes.length === 0) return

  const { default: mermaid } = await import("mermaid")
  for (const node of nodes) {
    node.removeAttribute("data-processed")
    node.textContent = mermaidSource(node)
  }

  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: isDark ? "dark" : "default",
  })
  try {
    await mermaid.run({ nodes })
  } catch (error) {
    console.error("Failed to render Mermaid diagrams", error)
  }
}

function setupMermaidZoom() {
  if (typeof window === "undefined") return
  if ((window as Window & { __mermaidZoomBound?: boolean }).__mermaidZoomBound) {
    return
  }
  ;(window as Window & { __mermaidZoomBound?: boolean }).__mermaidZoomBound = true

  const overlay = document.createElement("div")
  overlay.className = "mermaid-zoom-overlay"
  overlay.setAttribute("hidden", "")
  overlay.setAttribute("role", "presentation")
  overlay.innerHTML = `
    <button type="button" class="mermaid-zoom-close" aria-label="关闭放大图">×</button>
    <div class="mermaid-zoom-dialog" role="dialog" aria-modal="true" aria-label="放大查看流程图"></div>
  `
  document.body.appendChild(overlay)

  const dialog = overlay.querySelector(".mermaid-zoom-dialog") as HTMLElement
  const closeBtn = overlay.querySelector(".mermaid-zoom-close") as HTMLElement

  const close = () => {
    overlay.setAttribute("hidden", "")
    dialog.innerHTML = ""
    document.body.style.removeProperty("overflow")
  }

  const open = (svg: SVGElement) => {
    const clone = svg.cloneNode(true) as SVGElement
    const viewBox = clone
      .getAttribute("viewBox")
      ?.trim()
      .split(/[\s,]+/)
      .map(Number)
    if (viewBox && viewBox.length >= 4) {
      clone.setAttribute("width", String(viewBox[2]))
      clone.setAttribute("height", String(viewBox[3]))
    }
    clone.removeAttribute("style")
    dialog.replaceChildren(clone)
    overlay.removeAttribute("hidden")
    document.body.style.overflow = "hidden"
    closeBtn.focus()
  }

  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) close()
  })
  closeBtn.addEventListener("click", close)
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !overlay.hasAttribute("hidden")) close()
  })

  document.addEventListener("click", (event) => {
    const target = event.target as HTMLElement | null
    if (!target || overlay.contains(target)) return
    const container = target.closest(".mermaid")
    if (!container) return
    const svg = container.querySelector("svg")
    if (!svg) return
    event.preventDefault()
    open(svg)
  })
}

export default {
  extends: DefaultTheme,
  setup() {
    const route = useRoute()
    const { isDark } = useData()
    const render = () => void renderMermaid(isDark.value)

    onMounted(render)
    watch(() => route.path, render)
    watch(isDark, render)
  },
  enhanceApp() {
    if (typeof window === "undefined") return
    setupMermaidZoom()
  },
} satisfies Theme
