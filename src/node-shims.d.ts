declare module 'node:child_process' {
  export type ExecFileOptions = {
    timeout?: number
    signal?: AbortSignal
    maxBuffer?: number
    encoding?: 'utf8'
    shell?: boolean
    windowsHide?: boolean
    env?: Record<string, string | undefined>
    cwd?: string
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

  export type SpawnOptions = {
    shell?: boolean
    stdio?: 'pipe' | 'ignore' | Array<'pipe' | 'ignore' | 'inherit'>
    windowsHide?: boolean
    env?: Record<string, string | undefined>
  }

  export interface ChildProcess {
    stdin: {
      write(chunk: string | Uint8Array): boolean
      end(): void
      on?(event: 'error', cb: (err: Error) => void): void
    } | null
    stdout?: {
      on(event: 'data', cb: (chunk: NodeBuffer | string) => void): void
    } | null
    on(event: 'error', cb: (err: Error) => void): this
    on(event: 'close', cb: (code: number | null, signal: string | null) => void): this
    kill(signal?: string): boolean
  }

  export function spawn(
    command: string,
    args: readonly string[],
    options?: SpawnOptions
  ): ChildProcess
}

declare module 'node:sqlite' {
  export type SQLInputValue = string | number | bigint | Uint8Array | null

  export interface StatementSync {
    get(...params: SQLInputValue[]): Record<string, unknown> | undefined
    all(...params: SQLInputValue[]): Array<Record<string, unknown>>
    run(...params: SQLInputValue[]): { changes: number | bigint; lastInsertRowid: number | bigint }
  }

  export interface DatabaseSyncOptions {
    readOnly?: boolean
    enableForeignKeyConstraints?: boolean
    timeout?: number
  }

  export class DatabaseSync {
    constructor(location: string, options?: DatabaseSyncOptions)
    prepare(sql: string): StatementSync
    exec(sql: string): void
    close(): void
  }
}

declare var process: {
  env: Record<string, string | undefined>
  argv: string[]
  execPath: string
  platform: string
  pid: number
  cwd(): string
}

interface NodeBuffer extends Uint8Array {
  toString(encoding?: 'utf8' | 'base64' | 'hex'): string
}

declare var Buffer: {
  from(input: string, encoding?: 'utf8' | 'base64' | 'hex'): NodeBuffer
  from(input: ArrayBuffer | Uint8Array | readonly number[]): NodeBuffer
  concat(list: readonly Uint8Array[], totalLength?: number): NodeBuffer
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
    isSymbolicLink(): boolean
  }

  export function readdir(path: string, options: { withFileTypes: true }): Promise<Dirent[]>
  export function readdir(path: string): Promise<string[]>
  export function readFile(path: string, encoding: 'utf8'): Promise<string>
  export function readFile(path: string): Promise<NodeBuffer>
  export function writeFile(path: string, data: string | Uint8Array, encoding?: 'utf8'): Promise<void>
  export function appendFile(path: string, data: string | Uint8Array, encoding?: 'utf8'): Promise<void>
  export function stat(path: string): Promise<FileStats>
  export function lstat(path: string): Promise<FileStats>
  export function realpath(path: string): Promise<string>
  export function rename(oldPath: string, newPath: string): Promise<void>
  export function symlink(target: string, path: string, type?: 'file' | 'dir' | 'junction'): Promise<void>
  export function mkdir(path: string, options?: { recursive?: boolean }): Promise<string | undefined>
  export function mkdtemp(prefix: string): Promise<string>
  export function utimes(path: string, atime: Date | number, mtime: Date | number): Promise<void>
  export function truncate(path: string, len?: number): Promise<void>
  export function chmod(path: string, mode: number): Promise<void>
  export function unlink(path: string): Promise<void>
  export function rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>
}

declare module 'node:fs' {
  export function statSync(path: string): {
    size: number
    mtimeMs: number
    isFile(): boolean
    isDirectory(): boolean
  }
}

declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}

declare module 'node:path' {
  export interface PlatformPath {
    readonly sep: string
    readonly delimiter: string
    join(...paths: string[]): string
    resolve(...paths: string[]): string
    normalize(p: string): string
    relative(from: string, to: string): string
    dirname(p: string): string
    basename(p: string, suffix?: string): string
    isAbsolute(p: string): boolean
  }
  export const sep: string
  export const delimiter: string
  export const win32: PlatformPath
  export const posix: PlatformPath
  export function join(...paths: string[]): string
  export function resolve(...paths: string[]): string
  export function normalize(p: string): string
  export function relative(from: string, to: string): string
  export function dirname(p: string): string
  export function basename(p: string, suffix?: string): string
  export function isAbsolute(p: string): boolean
}

declare module 'node:crypto' {
  export interface Hash {
    update(data: string | Uint8Array, inputEncoding?: 'utf8'): Hash
    digest(encoding: 'hex' | 'base64'): string
  }
  export function createHash(algorithm: string): Hash
}

declare module 'node:url' {
  export function fileURLToPath(url: string | URL): string
}
