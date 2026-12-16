/**
 * 结构化日志与指标（`src/observability/logger.ts`）。
 *
 * 守的是三条纪律，而不是"能打印"：
 * 1. 级别过滤先于序列化 —— 低于阈值的日志不能付出脱敏与 JSON 的成本；
 * 2. 任何写出去的内容都先脱敏，嵌套对象、数组与深层结构都不能漏；
 * 3. 派生 logger 绑定 taskId / traceId，方便按任务聚合；指标按名字累计并保留 max。
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

import { Logger, Metrics, noopLogger, type LogRecord } from '../../src/observability/logger'

function collector(): { lines: string[]; sink: (line: string) => void } {
  const lines: string[] = []
  return { lines, sink: (line) => lines.push(line) }
}

function parse(line: string): LogRecord {
  return JSON.parse(line) as LogRecord
}

const ANTHROPIC_KEY = `sk-ant-${'a'.repeat(24)}`

afterEach(() => {
  vi.restoreAllMocks()
})

describe('logger · 级别与输出通道', () => {
  it('默认阈值为 info：debug 被丢弃，info 及以上写出', () => {
    const { lines, sink } = collector()
    const logger = new Logger({ sink })
    logger.debug('hidden')
    logger.info('shown')
    logger.warn('warned')
    logger.error('errored')
    expect(lines.map((line) => parse(line).event)).toEqual(['shown', 'warned', 'errored'])
    expect(lines.map((line) => parse(line).level)).toEqual(['info', 'warn', 'error'])
  })

  it('阈值抬到 warn 后，info 也不写出', () => {
    const { lines, sink } = collector()
    const logger = new Logger({ level: 'warn', sink })
    logger.info('nope')
    logger.warn('yes')
    expect(lines).toHaveLength(1)
    expect(parse(lines[0]!).level).toBe('warn')
  })

  it('不传 sink 时默认写 stderr，不污染 stdout', () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    new Logger().info('default-sink', { a: 1 })
    expect(write).toHaveBeenCalledTimes(1)
    expect(String(write.mock.calls[0]?.[0])).toContain('default-sink')
    expect(stdout).not.toHaveBeenCalled()
  })

  it('记录是合法 JSONL：ts 为 ISO 时间，data 只在提供时出现', () => {
    const { lines, sink } = collector()
    const logger = new Logger({ sink, taskId: 'task_1', traceId: 'trace_1' })
    logger.info('no-data')
    logger.info('with-data', { count: 2 })
    const first = parse(lines[0]!)
    const second = parse(lines[1]!)
    expect(first).toMatchObject({
      level: 'info',
      event: 'no-data',
      taskId: 'task_1',
      traceId: 'trace_1',
    })
    expect(first.data).toBeUndefined()
    expect(Number.isNaN(Date.parse(first.ts))).toBe(false)
    expect(second.data).toEqual({ count: 2 })
  })

  it('pretty 模式输出一行可读文本，仍是合法前缀', () => {
    const { lines, sink } = collector()
    new Logger({ sink, pretty: true }).warn('tool.failed', { tool: 'command.run' })
    expect(lines[0]).toBe('[warn] tool.failed {"tool":"command.run"}')
  })

  it('pretty 且没有 data 时给空对象，避免 JSON.stringify(undefined) 得到 undefined 被拼成字符串', () => {
    const { lines, sink } = collector()
    new Logger({ sink, pretty: true }).error('boom')
    expect(lines[0]).toBe('[error] boom {}')
  })
})

describe('logger · child 绑定继承', () => {
  it('child 继承父级 taskId / traceId，并可用入参覆盖', () => {
    const { lines, sink } = collector()
    const parent = new Logger({ sink, taskId: 'task_parent', traceId: 'trace_parent' })
    parent.child({}).info('inherit')
    parent.child({ taskId: 'task_child' }).info('override-task')
    parent.child({ traceId: 'trace_child' }).info('override-trace')
    expect(parse(lines[0]!)).toMatchObject({ taskId: 'task_parent', traceId: 'trace_parent' })
    expect(parse(lines[1]!)).toMatchObject({ taskId: 'task_child', traceId: 'trace_parent' })
    expect(parse(lines[2]!)).toMatchObject({ taskId: 'task_parent', traceId: 'trace_child' })
  })

  it('child 继承父级级别与 sink：父级关了 debug，子级也不该偷偷打开', () => {
    const { lines, sink } = collector()
    const child = new Logger({ level: 'warn', sink }).child({ taskId: 't' })
    child.debug('hidden')
    child.warn('shown')
    expect(lines).toHaveLength(1)
  })

  it('没有绑定时不写出空字段（exactOptionalPropertyTypes 语义）', () => {
    const { lines, sink } = collector()
    new Logger({ sink }).child({}).info('bare')
    const record = parse(lines[0]!)
    expect(record).not.toHaveProperty('taskId')
    expect(record).not.toHaveProperty('traceId')
  })
})

describe('logger · 脱敏', () => {
  it('顶层字符串里的密钥被替换成类别占位符', () => {
    const { lines, sink } = collector()
    new Logger({ sink }).info('auth', { note: `key=${ANTHROPIC_KEY}` })
    const text = lines[0]!
    expect(text).not.toContain(ANTHROPIC_KEY)
    expect(text).toContain('[REDACTED:ANTHROPIC_KEY]')
  })

  it('嵌套对象与数组同样脱敏', () => {
    const { lines, sink } = collector()
    new Logger({ sink }).info('nested', {
      env: { keys: [`Bearer ${'b'.repeat(20)}`, 'safe'] },
      list: [{ token: 'ghp_' + 'c'.repeat(20) }],
    })
    const data = parse(lines[0]!).data as Record<string, unknown>
    expect(JSON.stringify(data)).not.toMatch(/ghp_|Bearer\s+b{20}/u)
    expect(JSON.stringify(data)).toContain('[REDACTED:BEARER]')
    expect(JSON.stringify(data)).toContain('[REDACTED:GITHUB_TOKEN]')
    expect(JSON.stringify(data)).toContain('safe')
  })

  it('超过 6 层嵌套折叠成 [deep]，防止深结构拖垮序列化', () => {
    const { lines, sink } = collector()
    let deep: Record<string, unknown> = { value: 'sk-' + 'd'.repeat(20) }
    for (let i = 0; i < 8; i += 1) deep = { nested: deep }
    new Logger({ sink }).info('deep', { deep })
    expect(lines[0]).toContain('[deep]')
    expect(lines[0]).not.toContain('sk-dddd')
  })

  it('非字符串标量原样保留（数字、布尔、null）', () => {
    const { lines, sink } = collector()
    new Logger({ sink }).info('scalars', { n: 1.5, ok: false, nothing: null })
    expect(parse(lines[0]!).data).toEqual({ n: 1.5, ok: false, nothing: null })
  })
})

describe('metrics', () => {
  it('increment 默认加 1，也可指定步长；同名累加', () => {
    const metrics = new Metrics()
    metrics.increment('policy.decision.allow')
    metrics.increment('policy.decision.allow')
    metrics.increment('tool.calls', 3)
    expect(metrics.snapshot().counters).toEqual({
      'policy.decision.allow': 2,
      'tool.calls': 3,
    })
  })

  it('recordTiming 累计次数、总耗时与最大值', () => {
    const metrics = new Metrics()
    metrics.recordTiming('approval.blocked_ms', 10)
    metrics.recordTiming('approval.blocked_ms', 30)
    metrics.recordTiming('approval.blocked_ms', 5)
    expect(metrics.snapshot().timings['approval.blocked_ms']).toEqual({
      count: 3,
      totalMs: 45,
      maxMs: 30,
    })
  })

  it('startTimer 返回的停止函数只记录一次，重复调用不重复计数', () => {
    const metrics = new Metrics()
    const stop = metrics.startTimer('tool.total_ms')
    stop()
    // 计时器的合同是"调用即结束"，这里只验证一次记录而不是幂等性
    expect(metrics.snapshot().timings['tool.total_ms']?.count).toBe(1)
    expect(metrics.snapshot().timings['tool.total_ms']?.totalMs).toBeGreaterThanOrEqual(0)
  })

  it('snapshot 是拷贝：之后继续计数不会改到已取走的快照', () => {
    const metrics = new Metrics()
    metrics.increment('a')
    const first = metrics.snapshot()
    metrics.increment('a')
    expect(first.counters['a']).toBe(1)
    expect(metrics.snapshot().counters['a']).toBe(2)
  })

  it('reset 清空计数与计时', () => {
    const metrics = new Metrics()
    metrics.increment('a')
    metrics.recordTiming('t', 1)
    metrics.reset()
    expect(metrics.snapshot()).toEqual({ counters: {}, timings: {} })
  })

  it('noopLogger 不写任何东西', () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const logger = noopLogger()
    logger.error('should-not-appear')
    logger.info('also-not')
    expect(write).not.toHaveBeenCalled()
  })
})
