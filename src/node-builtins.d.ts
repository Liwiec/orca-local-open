// Minimal built-in Node.js runtime declarations so `tsc` type-checks with zero npm dependencies.

declare const process: {
  readonly execPath: string
  readonly platform: string
  readonly env: Record<string, string | undefined>
}

interface NodeBuffer extends Uint8Array {
  toString(encoding?: 'utf8' | 'hex' | 'base64'): string
}

type Buffer = NodeBuffer

declare module 'node:fs' {
  export interface Stats {
    readonly size: number
    readonly mtimeMs: number
    isFile(): boolean
    isDirectory(): boolean
  }
  export function statSync(path: string): Stats
}

declare module 'node:path' {
  export const sep: string
  export function dirname(path: string): string
  export function basename(path: string): string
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
  export function execFile(
    file: string,
    args: readonly string[],
    options: {
      timeout?: number
      maxBuffer?: number
      windowsHide?: boolean
    },
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ): unknown
}
