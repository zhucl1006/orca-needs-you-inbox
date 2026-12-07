import { execFile } from 'node:child_process'
import { InboxRpcError } from './protocol.ts'

export type CliExecOptions = {
  timeoutMs: number
  signal?: AbortSignal
}

export type CliExecResult = {
  stdout: string
  stderr: string
}

export interface CliRunner {
  exec(args: readonly string[], options: CliExecOptions): Promise<CliExecResult>
}

export type CliErrorPayload = {
  code?: string
  message?: string
  data?: Record<string, unknown>
}

export type CliEnvelope<T> =
  | { id?: string; ok: true; result: T }
  | { id?: string; ok: false; error: CliErrorPayload }

function tryParseErrorEnvelope(stdout: string): boolean {
  const trimmed = stdout.trim()
  if (!trimmed.startsWith('{')) {
    return false
  }
  try {
    const parsed = JSON.parse(trimmed) as { ok?: unknown; error?: unknown }
    return parsed.ok === false && typeof parsed.error === 'object' && parsed.error !== null
  } catch {
    return false
  }
}

export type NodeCliRunnerOptions = {
  command?: string
}

export function createNodeCliRunner(runnerOptions: NodeCliRunnerOptions = {}): CliRunner {
  const binary = runnerOptions.command ?? 'orca'
  return {
    exec(args, options) {
      return new Promise((resolve, reject) => {
        execFile(
          binary,
          [...args],
          {
            timeout: options.timeoutMs,
            signal: options.signal,
            maxBuffer: 10 * 1024 * 1024,
            encoding: 'utf8',
            shell: false
          },
          (error, stdout, stderr) => {
            if (!error) {
              resolve({ stdout: stdout ?? '', stderr: stderr ?? '' })
              return
            }
            const errObj = error as Error & {
              code?: string | number
              killed?: boolean
              signal?: string
              stdout?: string
              stderr?: string
            }
            const outText = typeof errObj.stdout === 'string' ? errObj.stdout : stdout ?? ''
            const errText = typeof errObj.stderr === 'string' ? errObj.stderr : stderr ?? ''

            if (errObj.code === 'ENOENT') {
              reject(
                new InboxRpcError(
                  'unavailable',
                  '未检测到本机 orca CLI，请在 Settings → Plugins 确认环境与授权后重试。'
                )
              )
              return
            }
            if (
              errObj.name === 'AbortError' ||
              errObj.code === 'ABORT_ERR' ||
              errObj.code === 'ETIMEDOUT' ||
              errObj.killed
            ) {
              reject(new InboxRpcError('timeout', '调用 orca CLI 超时或已取消。'))
              return
            }
            if (tryParseErrorEnvelope(outText)) {
              resolve({ stdout: outText, stderr: errText })
              return
            }
            reject(
              new InboxRpcError(
                'action_failed',
                errText.trim() || errObj.message || 'orca CLI 执行失败'
              )
            )
          }
        )
      })
    }
  }
}

export async function runOrcaJson<T>(
  runner: CliRunner,
  args: readonly string[],
  options: CliExecOptions
): Promise<CliEnvelope<T>> {
  const { stdout, stderr } = await runner.exec(args, options)
  const trimmed = stdout.trim()
  if (!trimmed) {
    throw new InboxRpcError('action_failed', stderr.trim() || 'orca CLI 未返回有效 JSON。')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    throw new InboxRpcError('action_failed', 'orca CLI 返回了无法解析的 JSON 输出。')
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new InboxRpcError('action_failed', 'orca CLI 返回了意外的响应结构。')
  }
  const envelope = parsed as {
    id?: unknown
    ok?: unknown
    result?: T
    error?: { code?: unknown; message?: unknown; data?: unknown }
  }
  const id = typeof envelope.id === 'string' && envelope.id.trim() ? envelope.id.trim() : undefined
  if (envelope.ok === true) {
    return id
      ? { id, ok: true, result: envelope.result as T }
      : { ok: true, result: envelope.result as T }
  }
  const code = typeof envelope.error?.code === 'string' ? envelope.error.code : 'action_failed'
  const message =
    typeof envelope.error?.message === 'string'
      ? envelope.error.message
      : stderr.trim() || 'orca CLI 返回失败。'
  const data =
    typeof envelope.error?.data === 'object' &&
    envelope.error.data !== null &&
    !Array.isArray(envelope.error.data)
      ? (envelope.error.data as Record<string, unknown>)
      : undefined
  return {
    ...(id ? { id } : {}),
    ok: false,
    error: data ? { code, message, data } : { code, message }
  }
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) {
    return []
  }
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workerCount = Math.max(1, Math.min(limit, items.length))

  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const current = nextIndex++
      results[current] = await worker(items[current], current)
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
  return results
}
