import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'
import * as path from 'node:path'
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

export type ResolveOrcaBinaryOptions = {
  command?: string
  platform?: string
  execPath?: string
  cwd?: string
  env?: Record<string, string | undefined>
  fileExists?: (candidate: string) => boolean
}

export type NodeCliRunnerOptions = ResolveOrcaBinaryOptions & {
  execFileFn?: typeof execFile
}

function isExistingFile(candidate: string): boolean {
  if (!candidate) {
    return false
  }
  try {
    return statSync(candidate).isFile()
  } catch {
    return false
  }
}

function safeProcessCwd(): string {
  try {
    return process.cwd()
  } catch {
    return ''
  }
}

function cleanEnvPath(raw?: string, platform?: string): string | undefined {
  if (typeof raw !== 'string') {
    return undefined
  }
  const stripped = raw.trim().replace(/^["']+|["']+$/g, '').trim()
  if (stripped.length === 0) {
    return undefined
  }
  if (!platform || (!stripped.includes('\\') && !stripped.includes('/'))) {
    return stripped
  }
  const p = selectPathApi(platform, stripped)
  const hasExplicitDotPrefix = stripped.startsWith('./') || stripped.startsWith('.\\')
  const normalized = p.normalize(stripped)
  if (
    hasExplicitDotPrefix &&
    !normalized.startsWith('./') &&
    !normalized.startsWith('.\\') &&
    !normalized.startsWith('../') &&
    !normalized.startsWith('..\\') &&
    !p.isAbsolute(normalized)
  ) {
    return `.${p.sep}${normalized}`
  }
  return normalized
}

function getEnvCaseInsensitive(
  env: Record<string, string | undefined>,
  name: string
): string | undefined {
  const direct = env[name]
  if (direct !== undefined) {
    return direct
  }
  const upper = name.toUpperCase()
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && key.toUpperCase() === upper) {
      return value
    }
  }
  return undefined
}

function selectPathApi(platform: string, samplePath?: string): path.PlatformPath {
  if (platform === 'win32') {
    if (samplePath && samplePath.startsWith('/') && !samplePath.includes('\\')) {
      return path.posix
    }
    return path.win32
  }
  return path.posix
}

function isWindowsDesktopOrcaBinary(
  candidate: string,
  execPath: string,
  fileExists: (p: string) => boolean
): boolean {
  const p = selectPathApi('win32', candidate)
  if (p.basename(candidate).toLowerCase() !== 'orca.exe') {
    return false
  }
  const dir = p.dirname(candidate)
  if (
    fileExists(p.join(dir, 'resources', 'bin', 'orca.exe')) ||
    fileExists(p.join(dir, 'resources', 'app.asar')) ||
    fileExists(p.join(dir, 'resources', 'electron.asar')) ||
    fileExists(p.join(dir, 'v8_context_snapshot.bin')) ||
    fileExists(p.join(dir, 'chrome_100_percent.pak'))
  ) {
    return true
  }
  if (
    execPath &&
    p.basename(execPath).toLowerCase() === 'orca.exe' &&
    p.basename(dir).toLowerCase() !== 'bin' &&
    candidate.replace(/\//g, '\\').toLowerCase() === execPath.replace(/\//g, '\\').toLowerCase()
  ) {
    return true
  }
  return false
}

export function resolveOrcaCliBinary(options: ResolveOrcaBinaryOptions = {}): string {
  const platform = options.platform ?? process.platform
  const explicitCommand = cleanEnvPath(options.command, platform)
  if (explicitCommand) {
    return explicitCommand
  }
  const env = options.env ?? process.env
  const execPath = cleanEnvPath(options.execPath ?? process.execPath ?? '', platform) ?? ''
  const cwd = cleanEnvPath(options.cwd ?? safeProcessCwd(), platform) ?? ''
  const fileExists = options.fileExists ?? isExistingFile

  const fromEnv = cleanEnvPath(getEnvCaseInsensitive(env, 'ORCA_CLI_COMMAND'), platform)
  if (fromEnv && fileExists(fromEnv)) {
    if (platform === 'win32' && isWindowsDesktopOrcaBinary(fromEnv, execPath, fileExists)) {
      const p = selectPathApi('win32', fromEnv)
      const redirected = p.join(p.dirname(fromEnv), 'resources', 'bin', 'orca.exe')
      if (fileExists(redirected)) {
        return redirected
      }
    } else {
      return fromEnv
    }
  }

  const fromBinDir = cleanEnvPath(getEnvCaseInsensitive(env, 'ORCA_CLI_BIN_DIR'), platform)
  if (fromBinDir) {
    const p = selectPathApi(platform, fromBinDir)
    const binCandidate = p.join(fromBinDir, platform === 'win32' ? 'orca.exe' : 'orca')
    if (
      fileExists(binCandidate) &&
      (platform !== 'win32' || !isWindowsDesktopOrcaBinary(binCandidate, execPath, fileExists))
    ) {
      return binCandidate
    }
  }

  if (platform !== 'win32') {
    return 'orca'
  }

  const candidates: string[] = []
  const seen = new Set<string>()
  const pushCandidate = (candidate: string): void => {
    if (!candidate) {
      return
    }
    const key = candidate.replace(/\//g, '\\').toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      candidates.push(candidate)
    }
  }

  if (execPath) {
    const p = selectPathApi('win32', execPath)
    const execDir = p.dirname(execPath)
    pushCandidate(p.join(execDir, 'resources', 'bin', 'orca.exe'))
    pushCandidate(p.join(execDir, 'bin', 'orca.exe'))
    const execParent = p.dirname(execDir)
    if (execParent && execParent !== execDir) {
      pushCandidate(p.join(execParent, 'resources', 'bin', 'orca.exe'))
      pushCandidate(p.join(execParent, 'bin', 'orca.exe'))
    }
  }

  if (cwd) {
    const p = selectPathApi('win32', cwd)
    pushCandidate(p.join(cwd, 'resources', 'bin', 'orca.exe'))
    pushCandidate(p.join(cwd, 'bin', 'orca.exe'))
  }

  const localAppData = cleanEnvPath(getEnvCaseInsensitive(env, 'LOCALAPPDATA'), 'win32')
  if (localAppData) {
    const p = selectPathApi('win32', localAppData)
    pushCandidate(p.join(localAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'))
    pushCandidate(p.join(localAppData, 'Programs', 'Orca', 'resources', 'bin', 'orca.exe'))
    pushCandidate(p.join(localAppData, 'orca', 'resources', 'bin', 'orca.exe'))
  }

  for (const pfKey of ['PROGRAMFILES', 'PROGRAMFILES(X86)']) {
    const pfVal = cleanEnvPath(getEnvCaseInsensitive(env, pfKey), 'win32')
    if (pfVal) {
      const p = selectPathApi('win32', pfVal)
      pushCandidate(p.join(pfVal, 'Orca', 'resources', 'bin', 'orca.exe'))
      pushCandidate(p.join(pfVal, 'orca', 'resources', 'bin', 'orca.exe'))
    }
  }

  for (const candidate of candidates) {
    if (fileExists(candidate) && !isWindowsDesktopOrcaBinary(candidate, execPath, fileExists)) {
      return candidate
    }
  }

  const rawPathEnv = getEnvCaseInsensitive(env, 'PATH') ?? ''
  for (const piece of rawPathEnv.split(';')) {
    const dir = cleanEnvPath(piece, 'win32')
    if (!dir) {
      continue
    }
    const p = selectPathApi('win32', dir)
    const nestedCli = p.join(dir, 'resources', 'bin', 'orca.exe')
    if (fileExists(nestedCli) && !isWindowsDesktopOrcaBinary(nestedCli, execPath, fileExists)) {
      return nestedCli
    }
    const directCli = p.join(dir, 'orca.exe')
    if (fileExists(directCli) && !isWindowsDesktopOrcaBinary(directCli, execPath, fileExists)) {
      return directCli
    }
  }

  const hazardDirs = [
    execPath ? selectPathApi('win32', execPath).dirname(execPath) : '',
    cwd
  ]
  for (const hazardDir of hazardDirs) {
    if (!hazardDir) {
      continue
    }
    const p = selectPathApi('win32', hazardDir)
    const hazardExe = p.join(hazardDir, 'orca.exe')
    if (fileExists(hazardExe) && isWindowsDesktopOrcaBinary(hazardExe, execPath, fileExists)) {
      return p.join(hazardDir, 'resources', 'bin', 'orca.exe')
    }
  }

  return 'orca.exe'
}

export function buildCliChildEnv(
  baseEnv: Record<string, string | undefined> = process.env
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined || key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') {
      continue
    }
    env[key] = value
  }
  return env
}

export function createNodeCliRunner(runnerOptions: NodeCliRunnerOptions = {}): CliRunner {
  const binary = resolveOrcaCliBinary(runnerOptions)
  const execFileImpl = runnerOptions.execFileFn ?? execFile
  return {
    exec(args, options) {
      const childEnv = buildCliChildEnv(runnerOptions.env ?? process.env)
      return new Promise((resolve, reject) => {
        execFileImpl(
          binary,
          [...args],
          {
            timeout: options.timeoutMs,
            signal: options.signal,
            maxBuffer: 10 * 1024 * 1024,
            encoding: 'utf8',
            shell: false,
            windowsHide: true,
            env: childEnv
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
  const safeLimit = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 1
  const workerCount = Math.max(1, Math.min(safeLimit, items.length))

  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const current = nextIndex++
      results[current] = await worker(items[current], current)
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
  return results
}
