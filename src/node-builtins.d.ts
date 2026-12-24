// Minimal built-in Node.js runtime declarations so `tsc` type-checks with zero npm dependencies.

declare const process: {
  readonly execPath: string
  readonly platform: string
  readonly env: Record<string, string | undefined>
}

interface NodeBuffer extends Uint8Array {
  subarray(begin?: number, end?: number): NodeBuffer
  toString(encoding?: 'utf8' | 'hex' | 'base64'): string
}

type Buffer = NodeBuffer

declare const Buffer: {
  alloc(size: number): NodeBuffer
  allocUnsafe(size: number): NodeBuffer
  from(input: string, encoding?: 'utf8' | 'hex' | 'base64'): NodeBuffer
  from(input: ArrayBuffer | ArrayLike<number>): NodeBuffer
  concat(list: ReadonlyArray<Uint8Array>, totalLength?: number): NodeBuffer
  byteLength(input: string, encoding?: 'utf8'): number
}

declare module 'node:fs' {
  export interface Stats {
    readonly size: number
    readonly mtimeMs: number
    isFile(): boolean
    isDirectory(): boolean
  }
  export interface Dirent {
    readonly name: string
    isDirectory(): boolean
    isFile(): boolean
  }
  export interface FSWatcher {
    close(): void
    on(event: 'error', listener: (err: Error) => void): this
  }
  export function existsSync(path: string): boolean
  export function statSync(path: string): Stats
  export function readdirSync(path: string, options: { withFileTypes: true }): Dirent[]
  export function readFileSync(path: string): Buffer
  export function writeFileSync(path: string, content: string | Uint8Array): void
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void
  export function mkdtempSync(prefix: string): string
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void
  export function renameSync(oldPath: string, newPath: string): void
  export function watch(
    filename: string,
    options: { persistent?: boolean },
    listener: (eventType: 'rename' | 'change', filename: string | null) => void
  ): FSWatcher
}

declare module 'node:os' {
  export function tmpdir(): string
}

declare module 'node:path' {
  export const sep: string
  export function join(...paths: string[]): string
  export function resolve(...paths: string[]): string
  export function basename(path: string, suffix?: string): string
  export function dirname(path: string): string
}

declare module 'node:crypto' {
  export interface Hash {
    update(data: string | Uint8Array): Hash
    digest(encoding: 'hex'): string
  }
  export function createHash(algorithm: 'sha256'): Hash
  export function randomBytes(size: number): Buffer
}

declare module 'node:child_process' {
  export interface ChildProcess {
    unref(): void
    on(event: 'error', listener: (err: Error) => void): this
    on(event: 'spawn', listener: () => void): this
  }
  export function spawn(
    command: string,
    args: readonly string[],
    options?: {
      detached?: boolean
      stdio?: 'ignore' | 'pipe'
      windowsHide?: boolean
    }
  ): ChildProcess
}
