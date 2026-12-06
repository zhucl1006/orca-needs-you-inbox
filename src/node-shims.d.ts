declare module 'node:child_process' {
  export type ExecFileOptions = {
    timeout?: number
    signal?: AbortSignal
    maxBuffer?: number
    encoding?: 'utf8'
    shell?: boolean
  }

  export type ExecFileCallback = (
    error: (Error & {
      code?: string | number
      killed?: boolean
      signal?: string
      stdout?: string
      stderr?: string
    }) | null,
    stdout: string,
    stderr: string
  ) => void

  export function execFile(
    file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: ExecFileCallback
  ): void
}

declare var process: {
  env: Record<string, string | undefined>
  argv: string[]
  execPath: string
}
