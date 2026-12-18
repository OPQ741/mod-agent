/**
 * ③ 模型决策，连同错误处理一起放在这里：
 * - 取消 → `cancelled` 终态（不是 failed，免得 `--continue` 把它当成待修错误）；
 * - 流式：增量按阈值合并成 `agent.message_delta`，退避重试转成 `retry.api`；
 * - `MODEL_STREAM_INTERRUPTED` → 把"已经完整收到"的工具调用补成合法历史，
 *   让模型下一轮重新决定（每任务最多一次，见 `MAX_STREAM_RECOVERIES`）。
 *
 * 返回三种结果：拿到响应 / 本轮结束回去重建上下文 / 任务到终态。
 */

import type { TaskEvent } from '../../shared/contracts'
import type { RetryEvent } from '../../model/gateway'
import type { ContentBlock, ModelRequest, ModelResponse, ModelUsage } from '../../model/types'
import { AppError, toAppError } from '../../shared/errors'
import {
  estimateMessagesTokens,
  estimateTokens,
  estimateToolSpecsTokens,
} from '../../shared/tokens'
import { readCompletedToolCalls } from './messages'
import {
  DELTA_PERSIST_INTERVAL_MS,
  DELTA_PERSIST_MAX_CHARS,
  DELTA_SENTENCE_BREAK,
  MAX_STREAM_RECOVERIES,
} from './stream'
import type { LoopRuntime, StageResult } from './state'
import type { TurnContext } from './context'

/** 模型阶段的产物：要么拿到响应，要么按阶段语义结束本轮。 */
type ModelStep = { kind: 'response'; response: ModelResponse } | StageResult

export async function* callModel(
  rt: LoopRuntime,
  turn: TurnContext,
): AsyncGenerator<TaskEvent, ModelStep, void> {
  const messages = rt.s.messages
  /* ---- ③ 模型决策 ---- */
  rt.s.turns += 1
  rt.s.usage.rounds = rt.s.turns
  // 非流式下的退避重试先收进缓冲，请求结束后按序补发（退避期间生成器在 await，发不出去）。
  // 事件流里需要这条记录，才能解释那段等待。
  const retryBuffer: RetryEvent[] = []
  // 两条分支都在 try 内赋值，没有响应的情况已在分支里 throw，编译器看不到，用断言兜住。
  let response!: ModelResponse
  // 这一轮已流式吐给用户的正文。断流恢复要把它写回 assistant 历史，
  // 否则模型下一轮不知道自己说过什么，会从头再讲一遍。
  let streamedText = ''
  // 流式正文的落库检查点缓冲：逐块先走内存临时通道，整句 / 定时 / 到上限再写一条事件。
  let pendingText = ''
  let lastPersistAt = Date.now()
  try {
    const request: ModelRequest = {
      model: rt.deps.settings.model ?? 'default',
      system:
        typeof turn.sentMessages[0]?.content === 'string'
          ? turn.sentMessages[0].content
          : rt.options.systemPrompt,
      messages: turn.sentMessages.filter((m) => m.role !== 'system'),
      tools: turn.assembled.specs,
      // 装配阶段算好的断点位置，交给适配器决定是否使用。
      cacheToolBreakpoint: turn.assembled.cacheBreakpoint,
      maxTokens: 8_192,
    }
    const streaming = rt.deps.gateway.capabilities.streaming === true
    // 本次请求的本地估算，用于和供应商返回的 usage 对照校准（不参与计费）。
    const estimatedInputTokens =
      estimateTokens(request.system ?? '') +
      estimateMessagesTokens(request.messages) +
      estimateToolSpecsTokens(request.tools)
    const requestStartedAt = Date.now()
    yield await rt.sink.emit('model.requested', {
      turn: rt.s.turns,
      model: request.model,
      messages: request.messages.length,
      tools: request.tools.length,
      streaming,
    })

    // 按能力位选择：后端声明了流式就走流式，否则退回 `generate()`。
    if (streaming) {
      let streamed: ModelResponse | undefined

      for await (const event of rt.deps.gateway.stream(request, rt.options.signal)) {
        if (event.type === 'retry') {
          // 流式下的退避是实时事件，不需要像非流式那样先缓冲再补发
          yield await rt.sink.emit('retry.api', { ...event.event })
          continue
        }
        if (event.type === 'done') {
          streamed = event.response
          continue
        }
        if (event.delta.type !== 'text') continue

        streamedText += event.delta.text
        pendingText += event.delta.text
        // 逐块立即送 UI，但只存在内存里，不写 SQLite。
        try {
          rt.options.onTransientEvent?.({
            taskId: rt.options.taskId,
            type: 'agent.message_delta',
            timestamp: rt.now().toISOString(),
            payload: { turn: rt.s.turns, text: event.delta.text },
          })
        } catch {
          // 终端渲染异常不能打断模型流，落库检查点仍会保存完整正文。
        }

        const reachedCheckpoint =
          pendingText.length >= DELTA_PERSIST_MAX_CHARS ||
          DELTA_SENTENCE_BREAK.test(pendingText) ||
          Date.now() - lastPersistAt >= DELTA_PERSIST_INTERVAL_MS
        if (reachedCheckpoint) {
          yield await rt.sink.emit('agent.message_delta', { turn: rt.s.turns, text: pendingText })
          pendingText = ''
          lastPersistAt = Date.now()
        }
      }

      // 结尾残量要落一条，否则恢复/审计算不到最后一句（UI 早已通过临时通道看到）
      if (pendingText.length > 0) {
        yield await rt.sink.emit('agent.message_delta', { turn: rt.s.turns, text: pendingText })
        pendingText = ''
      }
      if (!streamed) {
        throw new AppError(
          'MODEL_INVALID_OUTPUT',
          'Model stream completed without a final response (no end chunk)',
        )
      }
      response = streamed
      yield await rt.sink.emit('model.responded', {
        turn: rt.s.turns,
        model: response.model,
        durationMs: Date.now() - requestStartedAt,
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
        toolCalls: response.toolCalls.length,
        stopReason: response.stopReason,
        streamed: streaming,
      })
    } else {
      response = await rt.deps.gateway.generate(request, rt.options.signal, {
        onRetry: (event) => retryBuffer.push(event),
      })
      yield await rt.sink.emit('model.responded', {
        turn: rt.s.turns,
        model: response.model,
        durationMs: Date.now() - requestStartedAt,
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
        toolCalls: response.toolCalls.length,
        stopReason: response.stopReason,
        streamed: false,
      })
    }
    // 用供应商口径的实际 prompt token 校准估算器；下一轮压缩判断按新系数比较窗口。
    rt.s.tokenCalibrator.observe(estimatedInputTokens, actualPromptTokens(response.usage))
  } catch (err) {
    for (const retry of retryBuffer.splice(0, retryBuffer.length)) {
      yield await rt.sink.emit('retry.api', { ...retry })
    }
    // 取消落到 `cancelled` 而不是 `failed`：请求在飞或退避中被中断时网关抛 `CANCELLED`，
    // 不分流的话用户按一次停止就会得到失败终态，并让 `--continue` 当成待修错误。
    if (rt.options.signal?.aborted) {
      yield await rt.sink.emit('task.warning', {
        reason: 'cancelled',
        message: 'Cancelled while waiting for the model',
      })
      const toCancelling = await rt.moveTo('cancelling')
      if (toCancelling) yield toCancelling
      const settled = await rt.finish('cancelled', 'cancelled', 'Cancelled by user or caller')
      if (settled.event) yield settled.event
      return { kind: 'finished', outcome: settled.outcome }
    }
    const appError = toAppError(err, 'MODEL_INVALID_OUTPUT')

    // 断流恢复：把断之前已完整收到的工具调用补成合法历史，让模型继续，
    // 免得一次网络抖动废掉整轮。约束：
    // 1. 只补 `complete` 的调用，参数残缺的不执行，也不假装执行过；
    // 2. 补完立刻 `continue`，不在本轮执行这些工具。历史里它们是"未执行"的失败结果，
    //    由模型重新决定；
    // 3. 每个任务最多恢复一次，防止抖动时无限循环。
    if (appError.code === 'MODEL_STREAM_INTERRUPTED') {
      const completed = readCompletedToolCalls(appError)
      if (completed.length > 0 && rt.s.streamRecoveries < MAX_STREAM_RECOVERIES) {
        rt.s.streamRecoveries += 1
        rt.deps.metrics.increment('model.stream_recovered')
        yield await rt.sink.emit('task.warning', {
          reason: 'stream_interrupted',
          message: appError.message,
          recoveredToolCalls: completed.length,
          recoveriesLeft: MAX_STREAM_RECOVERIES - rt.s.streamRecoveries,
        })

        const blocks: ContentBlock[] = []
        if (streamedText.length > 0) blocks.push({ type: 'text', text: streamedText })
        for (const call of completed) {
          blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.input })
        }
        messages.push({ role: 'assistant', content: blocks })
        messages.push({
          role: 'user',
          content: [
            ...completed.map((call) => ({
              type: 'tool_result' as const,
              toolUseId: call.id,
              content:
                'Not executed: the response stream was interrupted before this call could run. ' +
                'Re-issue it if it is still needed.',
              isError: true,
            })),
            {
              type: 'text' as const,
              text:
                'Your previous response was cut off mid-stream. The tool calls above arrived complete ' +
                'but were never executed. Continue from there: re-issue what you still need, and do not ' +
                'repeat the part you already said.',
            },
          ],
        })
        await rt.flushMessages()
        return { kind: 'continue' }
      }
    }

    rt.deps.metrics.increment('model.error')
    yield await rt.sink.emit('task.failed', { code: appError.code, message: appError.message })
    const settled = await rt.finish('failed', 'error_during_execution', appError.message)
    if (settled.event) yield settled.event
    return { kind: 'finished', outcome: settled.outcome }
  }
  for (const retry of retryBuffer.splice(0, retryBuffer.length)) {
    yield await rt.sink.emit('retry.api', { ...retry })
  }

  rt.s.usage.inputTokens += response.usage.inputTokens
  rt.s.usage.outputTokens += response.usage.outputTokens
  rt.s.usage.costUsd = Number((rt.s.usage.costUsd + (response.costUsd ?? 0)).toFixed(6))

  return { kind: 'response', response }
}

/**
 * 供应商口径的实际 prompt token（含缓存读写）。
 *
 * 用 `total - output` 而不是 `inputTokens`：OpenAI 兼容的 `prompt_tokens` 已含
 * 缓存命中，直接相加会重复计算；Anthropic 的 `input_tokens` 不含缓存读写，
 * 只取它又会在长缓存会话里严重低估。两家的 total 都包含完整 prompt。
 */
function actualPromptTokens(usage: ModelUsage): number {
  const fromTotal = usage.totalTokens - usage.outputTokens
  if (Number.isFinite(fromTotal) && fromTotal > 0) return fromTotal
  return usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheCreationTokens ?? 0)
}
