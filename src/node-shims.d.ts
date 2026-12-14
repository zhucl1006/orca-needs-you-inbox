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
  platform: string
  pid: number
}

interface NodeBuffer extends Uint8Array {
  toString(encoding?: 'utf8' | 'base64' | 'hex'): string
}

declare var Buffer: {
  from(input: string, encoding?: 'utf8' | 'base64' | 'hex'): NodeBuffer
  from(input: ArrayBuffer | Uint8Array | readonly number[]): NodeBuffer
  isBuffer(value: unknown): value is NodeBuffer
}

declare module 'node:fs/promises' {
  export type Dirent = {
    name: string
    isDirectory(): boolean
    isFile(): boolean
  }

  export type FileStats = {
    size: number
    mtimeMs: number
    isFile(): boolean
    isDirectory(): boolean
  }

  export function readdir(path: string, options: { withFileTypes: true }): Promise<Dirent[]>
  export function readdir(path: string): Promise<string[]>
  export function readFile(path: string, encoding: 'utf8'): Promise<string>
  export function readFile(path: string): Promise<NodeBuffer>
  export function writeFile(path: string, data: string | Uint8Array, encoding?: 'utf8'): Promise<void>
  export function stat(path: string): Promise<FileStats>
  export function mkdir(path: string, options?: { recursive?: boolean }): Promise<string | undefined>
  export function mkdtemp(prefix: string): Promise<string>
  export function utimes(path: string, atime: Date | number, mtime: Date | number): Promise<void>
  export function unlink(path: string): Promise<void>
  export function rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>
}

declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}

declare module 'node:path' {
  export function join(...paths: string[]): string
  export function resolve(...paths: string[]): string
  export function dirname(p: string): string
  export function basename(p: string): string
}
