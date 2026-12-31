/**
 * 全屏 TUI 的 React Ink 实现（`TuiIo` 契约不变）。
 *
 * 和旧的手写 ANSI 整帧重绘相比：
 * - 布局与输出交给 Ink（备用屏幕、yoga 布局、增量/整帧重绘、光标与 resize 处理）；
 * - 视图由 `buildScreenModel` 纯函数投影，`components/` 下的 React Ink 组件只负责排版；
 * - 输入由 Ink `useInput` 统一接管（读输入、运行中快速输入、审批单选菜单），
 *   不再自己 `captureKeys` 抢 stdin 或与 readline 抢回显；
 * - 非 TTY 直通、无 raw 模式支持的测试替身（走 `base.ask`）保持旧行为。
 */

import { createElement } from 'react'
import { render as renderInk, type Instance, type Key } from 'ink'
import type { TaskEvent, TaskMode } from '../../../../shared/contracts'
import { isRecord } from '../../../../shared/guards'
import type { CliIo, CliSelectOption } from '../../../io'
import { createPaletteFor, detectUiCapabilities, type Palette } from '../../shared/color'
import { createSystemLoadSampler, type SystemLoad, type SystemLoadSampler } from '../system-load'
import { selectSymbols, type Symbols } from '../../shared/symbols'
import { applyBoardEvent, classifyTool, createTaskBoard, type TaskBoardState } from '../task-board'
import { formatToolFailure } from '../../output/render'
import {
  initialPresentationState,
  projectEvent,
  projectTransient,
} from '../../output/presenters/project'
import type { TaskPresentationState } from '../../output/presenters/types'
import { stripAnsi } from '../../shared/text'
import {
  LINE_TRUNCATION_MARKER,
  MAX_LOG_LINE_CHARS,
  MAX_TUI_ENTRIES,
  buildFinalSummary,
  formatElapsed,
  taskBoardTitle,
  terminalTitle,
  writeTerminalTitle,
  type LogLine,
  type TuiEntry,
  type TuiIo,
  type TuiMessage,
  type TuiOptions,
  type TuiSplashInfo,
} from '../shared'
import { App } from './components/App'
import { classifyEditorKey } from '../input/keys'
import { LineEditor } from '../input/line-editor'
import { buildScreenModel, type InputSnapshot, type ScreenModel } from './model'
import { TerminalOutput, supportsRawMode } from '../terminal'

interface SelectState {
  question: string
  options: readonly CliSelectOption[]
  selected: number
  finish: (value: string | null) => void
}

export function createTuiIo(base: CliIo, options: TuiOptions): TuiIo {
  // 非 TTY 直通：重定向到文件时不写控制符，也不进入备用屏幕。
  if (!base.isTty) {
    return {
      isTty: false,
      out: (text) => base.out(text),
      err: (text) => base.err(text),
      ask: (question) => base.ask(question),
      event: (event) => {
        if (base.event) base.event(event)
        else base.err(`[${event.type}]\\n`)
      },
      setStatus: () => {},
      setMode: () => {},
      getStatus: () => '就绪',
      screen: 'fullscreen',
      close: () => base.close(),
    }
  }

  const stdin: NodeJS.ReadableStream = options.stdin ?? process.stdin
  const inputActive = supportsRawMode(stdin)

  let mode = options.mode
  let status = '就绪'
  let footerPrompt = '> '
  let reading = false
  const editor = new LineEditor()
  let askResolve: ((value: string | null) => void) | undefined
  let closed = false
  let timer: NodeJS.Timeout | undefined
  /** 启动横幅信息（版本 / 模型）；由 REPL 的 `splash()` 注入，头部与底栏都从这里取。 */
  let splashInfo: TuiSplashInfo | undefined
  let userMessageCount = 0
  const capabilities = options.capabilities ?? detectUiCapabilities(base)
  const symbols: Symbols = selectSymbols(capabilities)
  footerPrompt = `${symbols.prompt} `
  // 整帧重绘时颜色要在 `fit()` 之后套，否则会被宽度计算剥掉。
  let palette: Palette = createPaletteFor(capabilities, options.theme)
  /** 底部状态栏的计算机负载；注入时每次渲染现取，否则由采样器定时更新。 */
  let sampledLoad: SystemLoad | undefined
  let loadSampler: SystemLoadSampler | undefined
  if (options.systemLoad) {
    sampledLoad = options.systemLoad()
  } else if (options.attachResize !== false && base.isTty && process.stdout.isTTY === true) {
    loadSampler = createSystemLoadSampler()
  }
  const entries: TuiEntry[] = []
  const messages = new Map<string, TuiMessage>()
  const presentationStates = new Map<string, TaskPresentationState>()
  const projectionMode = (): TaskMode =>
    mode === 'ask' || mode === 'plan' || mode === 'edit' || mode === 'autopilot' ? mode : 'edit'
  let board: TaskBoardState = createTaskBoard()
  let entryOffset = 0
  // 模型流式 delta 通常按 token/小片段到达；把同一行的连续片段合并，
  // 避免每个 delta 都变成一条 LogLine，造成视觉碎片和 O(delta × log) 重排。
  let lineOpen = false
  let resizeTimer: NodeJS.Timeout | undefined
  const spinnerFrames = symbols.spinner
  const animate = options.animate ?? (base.isTty && process.stdout.isTTY === true)
  const spinnerDelayMs = options.spinnerDelayMs ?? 180
  const spinnerHeartbeatMs = options.spinnerHeartbeatMs ?? 10_000
  let spinnerTimer: NodeJS.Timeout | undefined
  let spinnerDelayTimer: NodeJS.Timeout | undefined
  let spinnerHeartbeatTimer: NodeJS.Timeout | undefined
  let retryLabelTimer: NodeJS.Timeout | undefined
  let spinnerActive = false
  let spinnerFrameIndex = 0
  let spinnerLabel = '等待模型响应'
  let spinnerStartedAt = 0
  let busyInputHandler: ((line: string) => void) | undefined
  let busyBuffer = ''
  let promptActive = false
  let selectState: SelectState | undefined
  let instance: Instance | undefined
  let unsubscribeResize: (() => void) | undefined

  const clearHeartbeat = (): void => {
    if (spinnerHeartbeatTimer) clearInterval(spinnerHeartbeatTimer)
    spinnerHeartbeatTimer = undefined
  }
  const scheduleHeartbeat = (): void => {
    clearHeartbeat()
    if (!animate || closed || spinnerHeartbeatMs <= 0) return
    // 心跳只负责驱动整帧重绘，让顶部/底部 spinner 的耗时持续刷新；
    // 不再往对话区追加“⋯ 等待模型响应 · 已等待 10.0s”这类事后残留的日志行。
    spinnerHeartbeatTimer = setInterval(() => {
      if (!spinnerActive || closed) return
      schedule()
    }, spinnerHeartbeatMs)
    spinnerHeartbeatTimer.unref?.()
  }
  const stopSpinner = (): void => {
    spinnerActive = false
    if (spinnerDelayTimer) clearTimeout(spinnerDelayTimer)
    spinnerDelayTimer = undefined
    if (retryLabelTimer) clearTimeout(retryLabelTimer)
    retryLabelTimer = undefined
    if (spinnerTimer) clearInterval(spinnerTimer)
    spinnerTimer = undefined
    clearHeartbeat()
  }
  const startSpinner = (label?: string): void => {
    if (label !== undefined) spinnerLabel = label
    if (retryLabelTimer) clearTimeout(retryLabelTimer)
    retryLabelTimer = undefined
    if (!animate || closed) return
    spinnerStartedAt = Date.now()
    spinnerFrameIndex = 0
    scheduleHeartbeat()
    if (spinnerActive) {
      schedule()
      return
    }
    spinnerActive = true
    spinnerDelayTimer = setTimeout(() => {
      spinnerDelayTimer = undefined
      if (!spinnerActive || closed) return
      schedule()
      spinnerTimer = setInterval(() => {
        spinnerFrameIndex += 1
        schedule()
      }, 90)
      spinnerTimer.unref?.()
    }, spinnerDelayMs)
    spinnerDelayTimer.unref?.()
  }
  const updateSpinner = (label: string): void => {
    if (spinnerLabel === label) return
    spinnerLabel = label
    spinnerStartedAt = Date.now()
    scheduleHeartbeat()
    if (spinnerActive) schedule()
  }

  const size = (): { columns: number; rows: number } => ({
    columns: Math.max(20, options.columns ?? process.stdout.columns ?? 80),
    rows: Math.max(10, options.rows ?? process.stdout.rows ?? 24),
  })

  const busyMode = (): boolean =>
    Boolean(busyInputHandler) && inputActive && !reading && !promptActive && !selectState

  const buildModel = (): ScreenModel => {
    const { columns, rows } = size()
    const spinnerFrame =
      spinnerFrames[spinnerFrameIndex % spinnerFrames.length] ?? spinnerFrames[0] ?? '*'
    const load = options.systemLoad ? options.systemLoad() : sampledLoad
    const input: InputSnapshot = {
      reading,
      prompt: footerPrompt,
      chars: editor.charList,
      cursor: editor.cursorIndex,
      busyMode: busyMode(),
      busyBuffer,
      ...(selectState
        ? {
            select: {
              question: selectState.question,
              options: selectState.options,
              selected: selectState.selected,
            },
          }
        : {}),
    }
    return buildScreenModel({
      columns,
      rows,
      workspace: options.workspace,
      mode,
      status,
      ...(splashInfo ? { splashInfo } : {}),
      capabilities,
      symbols,
      palette,
      entries,
      board,
      spinner: {
        active: spinnerActive,
        frame: spinnerFrame,
        label: spinnerLabel,
        startedAt: spinnerStartedAt,
      },
      now: Date.now(),
      input,
      ...(load ? { load } : {}),
    })
  }

  const flushNow = (): void => {
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
    if (closed || !instance) return
    instance.rerender(createElement(App, { model: buildModel(), onKey: handleKey, inputActive }))
  }

  const schedule = (): void => {
    if (closed || timer) return
    timer = setTimeout(() => {
      timer = undefined
      flushNow()
    }, 40)
    // 不让一帧重绘拖住进程退出
    timer.unref?.()
  }

  const runningStatusText = (): string => {
    const elapsed = formatElapsed((Date.now() - (board.startedAt || spinnerStartedAt)) / 1000)
    const done = board.steps.filter((step) => step.status === 'done').length
    const active = board.steps.find((step) => step.status === 'in_progress')
    const parts: string[] = []
    if (board.steps.length > 0) parts.push(`步骤 ${done}/${board.steps.length}`)
    if (active) {
      parts.push(`当前：${active.title}${active.detail ? ` · ${active.detail}` : ''}`)
    }
    if (board.command) parts.push(`命令：${board.command.text}`)
    parts.push(`已运行 ${elapsed}`)
    return parts.join(' · ')
  }

  const trimEntries = (): void => {
    const activeCount = entries.length - entryOffset
    if (activeCount <= MAX_TUI_ENTRIES) return

    const removeCount = activeCount - MAX_TUI_ENTRIES
    for (let index = entryOffset; index < entryOffset + removeCount; index += 1) {
      const entry = entries[index]
      if (entry?.kind === 'message') messages.delete(entry.id)
    }
    entryOffset += removeCount

    // 延迟压缩，避免高频事件下每次都 shift / splice。
    if (entryOffset >= MAX_TUI_ENTRIES) {
      entries.splice(0, entryOffset)
      entryOffset = 0
    }
  }

  const append = (text: string, tone: LogLine['tone'], rich = false): void => {
    const clean = text.replace(/\r/g, '')
    const parts = clean.split('\n')
    const endsWithNewline = clean.endsWith('\n')
    if (endsWithNewline) parts.pop()

    for (const [index, part] of parts.entries()) {
      const isFirst = index === 0
      const previous = entries[entries.length - 1]
      const incoming =
        isFirst && lineOpen && previous?.kind === 'log' && previous.tone === tone
          ? previous.text + part
          : part
      const bounded =
        incoming.length > MAX_LOG_LINE_CHARS
          ? incoming.slice(0, MAX_LOG_LINE_CHARS - LINE_TRUNCATION_MARKER.length) +
            LINE_TRUNCATION_MARKER
          : incoming
      if (isFirst && lineOpen && previous?.kind === 'log' && previous.tone === tone) {
        previous.text = bounded
      } else {
        entries.push(
          rich
            ? { kind: 'log', text: bounded, tone, rich: true }
            : { kind: 'log', text: bounded, tone },
        )
      }
    }

    // 空字符串/单独换行仍然需要正确结束当前行。
    lineOpen = !endsWithNewline && parts.length > 0
    trimEntries()
    schedule()
  }

  const upsertMessage = (message: TuiMessage): void => {
    const current = messages.get(message.id)
    if (current) {
      current.role = message.role
      current.status = message.status
      current.text = message.text.slice(0, MAX_LOG_LINE_CHARS)
      current.tone = message.tone
    } else {
      const bounded = { ...message, text: message.text.slice(0, MAX_LOG_LINE_CHARS) }
      messages.set(message.id, bounded)
      entries.push(bounded)
      trimEntries()
    }
    schedule()
  }

  // 事件可能被持久化 / 重连层重发，用有界滑动窗口去重，避免重复追加助手文本。
  const seenEventIds = new Set<string>()
  const eventIdRing = new Array<string | undefined>(4_096).fill(undefined)
  const MAX_SEEN_EVENT_IDS = eventIdRing.length
  let eventIdCursor = 0
  let eventIdCount = 0

  const event = (item: TaskEvent): void => {
    const eventKey = `${item.taskId}:${item.eventId}`
    if (seenEventIds.has(eventKey)) return
    if (eventIdCount < MAX_SEEN_EVENT_IDS) {
      eventIdRing[(eventIdCursor + eventIdCount) % MAX_SEEN_EVENT_IDS] = eventKey
      eventIdCount += 1
    } else {
      const expired = eventIdRing[eventIdCursor]
      if (expired !== undefined) seenEventIds.delete(expired)
      eventIdRing[eventIdCursor] = eventKey
      eventIdCursor = (eventIdCursor + 1) % MAX_SEEN_EVENT_IDS
    }
    seenEventIds.add(eventKey)

    const payload = isRecord(item.payload) ? item.payload : {}
    board = applyBoardEvent(board, item)
    const taskPrefix = item.taskId

    switch (item.type) {
      case 'model.requested':
        startSpinner('等待模型响应')
        break
      case 'model.responded':
        startSpinner('整理响应')
        break
      case 'agent.message_delta':
        stopSpinner()
        break
      case 'task.status_changed':
        if (payload.to === 'running') startSpinner('等待模型响应')
        break
      case 'tool.started': {
        const tool = typeof payload.tool === 'string' ? payload.tool : 'tool'
        const kind = classifyTool(tool)
        const label =
          kind === 'read'
            ? '检查代码'
            : kind === 'edit'
              ? '修改代码'
              : kind === 'command'
                ? '运行命令'
                : `执行 ${tool}`
        startSpinner(label)
        break
      }
      case 'tool.completed':
        startSpinner('等待模型响应')
        break
      case 'approval.required':
        stopSpinner()
        break
      case 'approval.decided':
        startSpinner('继续执行')
        break
      case 'validation.started':
        updateSpinner('运行验证')
        break
      case 'retry.api': {
        const attempt = typeof payload.attempt === 'number' ? payload.attempt : '?'
        const maxRetries = typeof payload.maxRetries === 'number' ? payload.maxRetries : '?'
        const retryDelayMs =
          typeof payload.retryDelayMs === 'number' ? payload.retryDelayMs : undefined
        const retryLabel = `请求失败，等待重试（${attempt}/${maxRetries}）`
        startSpinner(retryLabel)
        if (retryDelayMs !== undefined && retryDelayMs >= 0) {
          if (retryLabelTimer) clearTimeout(retryLabelTimer)
          retryLabelTimer = setTimeout(() => {
            retryLabelTimer = undefined
            if (spinnerActive && spinnerLabel === retryLabel) {
              updateSpinner(`等待模型响应（重试 ${attempt}/${maxRetries}）`)
            }
          }, retryDelayMs)
          retryLabelTimer.unref?.()
        }
        break
      }
      case 'task.completed':
      case 'task.failed':
      case 'task.cancelled':
        stopSpinner()
        break
      default:
        break
    }

    const ctx = { mode: projectionMode(), verbose: false }

    if (item.type === 'agent.message_delta') {
      const turn = typeof payload.turn === 'number' ? payload.turn : 0
      const id = `assistant:${taskPrefix}:${turn}`
      const current = messages.get(id)
      const deltaText = typeof payload.text === 'string' ? payload.text : ''
      if (deltaText.length === 0) return
      const previousState =
        presentationStates.get(taskPrefix) ?? initialPresentationState(taskPrefix)
      const projectedDelta = projectTransient(
        previousState,
        {
          taskId: taskPrefix,
          type: 'agent.message_delta',
          timestamp: item.timestamp,
          payload: { turn, text: deltaText },
        },
        ctx,
      )
      presentationStates.set(taskPrefix, projectedDelta.state)
      upsertMessage({
        kind: 'message',
        id,
        role: 'assistant',
        status: 'streaming',
        tone: 'normal',
        text: (current?.text ?? '') + deltaText,
      })
      return
    }

    const previousState = presentationStates.get(taskPrefix) ?? initialPresentationState(taskPrefix)
    const projected = projectEvent(previousState, item, ctx)
    presentationStates.set(taskPrefix, projected.state)

    // 投影层已把事件里的业务语义统一成 DisplayItem；这里只负责把它们映射成全屏消息列表。
    const markAssistantDone = (): void => {
      const failedTask = item.type === 'task.failed' || item.type === 'task.cancelled'
      for (const message of messages.values()) {
        if (
          message.id.startsWith(`assistant:${taskPrefix}:`) &&
          message.role === 'assistant' &&
          message.status === 'streaming'
        ) {
          message.status = failedTask ? 'failed' : 'completed'
        }
      }
    }

    for (const display of projected.items) {
      switch (display.kind) {
        case 'assistant-closed':
          markAssistantDone()
          break
        case 'tool-started': {
          // 内部只读与写文件不刷日志：读取聚合到底部看板，改动文件由最终摘要列出。
          if (display.category === 'read' || display.category === 'edit') break
          const messageId = `tool:${taskPrefix}:${display.callId || item.eventId}`
          const detail = display.detail ?? ''
          upsertMessage({
            kind: 'message',
            id: messageId,
            role: 'tool',
            status: 'running',
            tone: 'normal',
            text:
              display.category === 'command'
                ? `$ ${detail || display.tool}`
                : `tool · ${display.tool} · running${detail ? ` · ${detail}` : ''}`,
          })
          break
        }
        case 'tool-progress': {
          if (display.tool.length === 0 && display.text.length === 0) break
          const messageId = `tool:${taskPrefix}:${display.callId || item.eventId}`
          const current = messages.get(messageId)
          if (!current) break
          upsertMessage({
            kind: 'message',
            id: messageId,
            role: 'tool',
            status: 'running',
            tone: display.stream === 'stderr' ? 'warn' : 'normal',
            text: current.text + display.text,
          })
          break
        }
        case 'tool-finished': {
          if (display.category === 'read' || display.category === 'edit') break
          const messageId = `tool:${taskPrefix}:${display.callId || item.eventId}`
          const current = messages.get(messageId)
          const succeeded = display.status === 'succeeded'
          const messageStatus = succeeded ? 'completed' : 'failed'
          const duration = display.durationMs > 0 ? ` · ${display.durationMs}ms` : ''
          const errorCode = display.errorCode
          const error = errorCode
            ? `\n${formatToolFailure(errorCode, display.errorText)}${errorCode ? ` · ${errorCode}` : ''}`
            : ''
          if (display.category === 'command') {
            const command =
              display.command && display.command.length > 0
                ? display.command
                : (display.detail ?? '') || display.tool
            const summary =
              succeeded && display.resultSummary && display.resultSummary.length > 0
                ? ` ${display.resultSummary}`
                : ''
            upsertMessage({
              kind: 'message',
              id: messageId,
              role: 'tool',
              status: messageStatus,
              tone: messageStatus === 'failed' ? 'warn' : 'normal',
              text: succeeded
                ? `$ ${command} ${symbols.ok}${summary}${duration}`
                : `$ ${command} · 失败${duration}${error}`,
            })
          } else {
            upsertMessage({
              kind: 'message',
              id: messageId,
              role: 'tool',
              status: messageStatus,
              tone: messageStatus === 'failed' ? 'warn' : 'normal',
              text:
                (current?.text ?? `tool · ${display.tool}`) +
                `\n${succeeded ? 'completed' : 'failed'}${duration}${error}`,
            })
          }
          break
        }
        case 'approval-requested': {
          const messageId = `approval:${taskPrefix}:${display.approvalId || item.eventId}`
          upsertMessage({
            kind: 'message',
            id: messageId,
            role: 'system',
            status: 'pending',
            tone: 'warn',
            text: `${symbols.warn} 等待审批 · ${display.tool}${display.reasonText ? ` · ${display.reasonText}` : ''}`,
          })
          break
        }
        case 'approval-decided': {
          const messageId = `approval:${taskPrefix}:${display.approvalId || item.eventId}`
          upsertMessage({
            kind: 'message',
            id: messageId,
            role: 'system',
            status: 'resolved',
            tone: display.allowed ? 'normal' : 'warn',
            text: display.allowed
              ? `${symbols.ok} 已批准 · ${display.tool}`
              : display.decision === 'denied'
                ? `${symbols.fail} 已拒绝 · ${display.tool}`
                : `${symbols.ok} 已批准 · ${display.tool}`,
          })
          break
        }
        case 'warning':
          // 与 text 模式共用同一份人话描述；先剥控制序列再写入消息列表。
          upsertMessage({
            kind: 'message',
            id: `event:${item.eventId}`,
            role: 'system',
            status: 'completed',
            tone: 'warn',
            text: `${symbols.warn} ${stripAnsi(display.text)}`,
          })
          break
        case 'approval-expired':
        case 'assistant-delta':
        case 'cancelled':
        case 'failure':
        case 'file-changed':
        case 'final':
        case 'generic':
        case 'model-round':
        case 'plan':
        case 'retry':
        case 'status-line':
        case 'validation-finished':
        case 'validation-started':
          break
      }
    }

    if (
      item.type === 'task.completed' ||
      item.type === 'task.failed' ||
      item.type === 'task.cancelled'
    ) {
      for (const message of messages.values()) {
        const belongsToTask =
          message.id.startsWith(`assistant:${taskPrefix}:`) ||
          message.id.startsWith(`tool:${taskPrefix}:`)
        if (belongsToTask && (message.status === 'streaming' || message.status === 'running')) {
          message.status = item.type === 'task.completed' ? 'completed' : 'failed'
        }
      }
    }
  }

  // ---- 键盘处理：读输入 / 运行中快速输入 / 审批单选 ----
  const handleReadingKey = (input: string, key: Key): void => {
    const finish = askResolve
    if (!finish) return
    const cmd = classifyEditorKey(input, key)
    switch (cmd.kind) {
      case 'sigint':
        finish(null)
        process.emit('SIGINT', 'SIGINT')
        return
      case 'eof':
        if (editor.text.length === 0) finish(null)
        else if (editor.deleteForward()) flushNow()
        return
      case 'return':
        finish(editor.text)
        return
      case 'backspace':
        if (editor.backspace()) flushNow()
        return
      case 'delete':
        if (editor.deleteForward()) flushNow()
        return
      case 'left':
        if (editor.moveLeft()) flushNow()
        return
      case 'right':
        if (editor.moveRight()) flushNow()
        return
      case 'home':
        if (editor.moveHome()) flushNow()
        return
      case 'end':
        if (editor.moveEnd()) flushNow()
        return
      case 'clear':
        if (editor.clear()) flushNow()
        return
      case 'up':
        if (editor.historyUp()) flushNow()
        return
      case 'down':
        if (editor.historyDown()) flushNow()
        return
      case 'insert':
        if (editor.insert(cmd.text)) flushNow()
        return
      case 'ignore':
        return
    }
  }

  const handleBusyKey = (input: string, key: Key): void => {
    const cmd = classifyEditorKey(input, key)
    switch (cmd.kind) {
      case 'sigint':
        process.emit('SIGINT', 'SIGINT')
        return
      case 'return': {
        const submitted = busyBuffer
        busyBuffer = ''
        flushNow()
        if (submitted.trim().length > 0) busyInputHandler?.(submitted)
        return
      }
      case 'backspace':
        busyBuffer = [...busyBuffer].slice(0, -1).join('')
        flushNow()
        return
      case 'clear':
        busyBuffer = ''
        flushNow()
        return
      case 'insert':
        busyBuffer += cmd.text
        flushNow()
        return
      case 'eof':
      case 'delete':
      case 'left':
      case 'right':
      case 'home':
      case 'end':
      case 'up':
      case 'down':
      case 'ignore':
        return
    }
  }

  const handleSelectKey = (input: string, key: Key): void => {
    const state = selectState
    if (!state) return
    if (key.ctrl && input === 'c') {
      state.finish(null)
      return
    }
    if (key.upArrow || key.downArrow) {
      const delta = key.upArrow ? -1 : 1
      state.selected = (state.selected + delta + state.options.length) % state.options.length
      flushNow()
      return
    }
    if (key.return) {
      state.finish(state.options[state.selected]?.value ?? null)
      return
    }
    if (key.escape) {
      state.finish(null)
      return
    }
    if (key.ctrl || key.meta) return
    const normalized = [...input]
      .filter((ch) => ch >= ' ')
      .join('')
      .normalize('NFKC')
      .trim()
    if (normalized.length === 0) return
    const index = state.options.findIndex((option) => option.value === normalized)
    if (index >= 0) {
      state.selected = index
      state.finish(state.options[index]?.value ?? null)
    }
  }

  const handleKey = (input: string, key: Key): void => {
    if (closed) return
    if (selectState) {
      handleSelectKey(input, key)
      return
    }
    if (reading) {
      handleReadingKey(input, key)
      return
    }
    if (busyInputHandler && !promptActive) {
      handleBusyKey(input, key)
      return
    }
    if (key.ctrl && input === 'c') process.emit('SIGINT', 'SIGINT')
  }

  // ---- 读一行：raw 输入的测试替身/真实终端走 Ink；无 raw 模式支持继续走 base.ask ----
  const readInkLine = (isUserPrompt: boolean): Promise<string | null> =>
    new Promise((resolve) => {
      let settled = false
      const finish = (value: string | null): void => {
        if (settled) return
        settled = true
        askResolve = undefined
        if (value !== null && isUserPrompt) editor.remember(value)
        resolve(closed ? null : value)
      }
      askResolve = finish
      if (closed) finish(null)
    })

  const selectInk = (
    question: string,
    options: readonly CliSelectOption[],
    defaultIndex = options.length - 1,
  ): Promise<string | null> => {
    if (closed || options.length === 0) return Promise.resolve(null)
    return new Promise((resolve) => {
      let settled = false
      const finish = (value: string | null): void => {
        if (settled) return
        settled = true
        selectState = undefined
        resolve(value)
        flushNow()
      }
      selectState = {
        question,
        options,
        selected: Math.min(Math.max(defaultIndex, 0), options.length - 1),
        finish,
      }
      flushNow()
    })
  }

  // ---- Ink 挂载 ----
  const output = new TerminalOutput(base, size)
  writeTerminalTitle(base, terminalTitle(mode, status, symbols))
  const ink = renderInk(
    createElement(App, { model: buildModel(), onKey: handleKey, inputActive }),
    {
      stdout: output,
      stderr: output,
      stdin,
      exitOnCtrlC: false,
      patchConsole: false,
      interactive: true,
      alternateScreen: true,
    },
  )
  instance = ink

  const subscribeResize =
    options.subscribeResize ??
    ((listener: () => void): (() => void) => {
      if (options.attachResize === false || !process.stdout.isTTY) return () => {}
      process.stdout.on('resize', listener)
      return () => {
        process.stdout.off('resize', listener)
      }
    })
  unsubscribeResize = subscribeResize(() => {
    if (resizeTimer) clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => {
      resizeTimer = undefined
      if (closed) return
      output.emit('resize')
      flushNow()
    }, 50)
    resizeTimer.unref?.()
  })

  loadSampler?.start((value) => {
    sampledLoad = value
    schedule()
  })

  const tui: TuiIo = {
    isTty: base.isTty,
    out: (text) => append(text, 'normal'),
    err: (text) => append(text, 'warn'),
    rich: (text) => append(text, 'normal'),
    richErr: (text) => append(text, 'warn'),
    event,
    async ask(question: string): Promise<string | null> {
      const rawPrompt = question.replace(/\s+/g, ' ').trim() || '>'
      const isUserPrompt = rawPrompt === '>' || rawPrompt === symbols.prompt
      const displayPrompt = isUserPrompt ? symbols.prompt : rawPrompt
      footerPrompt = displayPrompt.endsWith(' ') ? displayPrompt : `${displayPrompt} `
      promptActive = true
      reading = true
      editor.reset()
      flushNow()
      try {
        const answer = inputActive ? await readInkLine(isUserPrompt) : await base.ask('')
        if (answer !== null) {
          const trimmed = answer.trim()
          if (isUserPrompt && trimmed.length > 0) {
            // 用户输入进对话区：整行背景带，与普通背景的 AI 回复区分。
            userMessageCount += 1
            upsertMessage({
              kind: 'message',
              id: `user:${userMessageCount}`,
              role: 'user',
              status: 'completed',
              tone: 'normal',
              text: trimmed,
            })
          } else {
            append(`${footerPrompt}${answer}`, 'normal')
          }
        }
        return answer
      } finally {
        reading = false
        promptActive = false
        footerPrompt = `${symbols.prompt} `
        editor.reset()
        flushNow()
      }
    },
    splash(info) {
      splashInfo = info
      writeTerminalTitle(base, terminalTitle(mode, status, symbols))
      flushNow()
    },
    setTheme(name) {
      palette = createPaletteFor(capabilities, name)
      flushNow()
    },
    setStatus(text) {
      if (status === text) return
      status = text
      writeTerminalTitle(base, terminalTitle(mode, status, symbols))
      if (status === '运行中') startSpinner('等待模型响应')
      else stopSpinner()
      schedule()
    },
    taskStarted(title) {
      board = createTaskBoard(taskBoardTitle(title), Date.now())
      schedule()
    },
    setBusyInput(handler) {
      if (handler) {
        busyInputHandler = handler
        busyBuffer = ''
      } else {
        busyInputHandler = undefined
        busyBuffer = ''
      }
      flushNow()
    },
    getRunningStatus: () => runningStatusText(),
    setMode(next) {
      if (mode === next) return
      mode = next
      writeTerminalTitle(base, terminalTitle(mode, status, symbols))
      schedule()
    },
    getStatus: () => status,
    screen: 'fullscreen',
    final(info) {
      stopSpinner()
      // 终态收起任务看板：不留着过期的 “Working · 2m52s” 挂在输入框上方。
      board = createTaskBoard()
      for (const entry of buildFinalSummary(info, board, palette, mode, symbols, true)) {
        append(`${entry.text}\n`, entry.error ? 'warn' : 'normal', true)
      }
      schedule()
    },
    close(): void {
      if (closed) return
      closed = true
      stopSpinner()
      if (timer) clearTimeout(timer)
      timer = undefined
      if (resizeTimer) clearTimeout(resizeTimer)
      resizeTimer = undefined
      unsubscribeResize?.()
      unsubscribeResize = undefined
      loadSampler?.stop()
      loadSampler = undefined
      askResolve?.(null)
      askResolve = undefined
      selectState?.finish(null)
      selectState = undefined
      const current = instance
      instance = undefined
      current?.unmount()
      base.close()
    },
  }

  if (inputActive) {
    tui.select = selectInk
  } else if (base.select) {
    const baseSelect = base.select.bind(base)
    tui.select = async (question, options, defaultIndex) => {
      promptActive = true
      flushNow()
      try {
        return await baseSelect(question, options, defaultIndex)
      } finally {
        promptActive = false
        flushNow()
      }
    }
  }
  return tui
}
