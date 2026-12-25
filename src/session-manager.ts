import { createHash, randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
  type FSWatcher
} from 'node:fs'
import { join } from 'node:path'
import type { OsLauncher } from './os-launcher'
import {
  DOWNLOAD_CHUNK_SIZE_BYTES,
  MAX_DOCUMENT_BYTES,
  UPLOAD_CHUNK_SIZE_BYTES,
  type ActionResult,
  type BeginTransferInput,
  type BeginTransferOutput,
  type CommitTransferOutput,
  type LocalChangedPayload,
  type ReadChunkOutput,
  type SendChunkInput,
  type SendChunkOutput,
  type SnapshotInfoOutput
} from './protocol'

interface PendingTransfer {
  panelId: string
  fileType: string
  totalBytes: number
  totalChunks: number
  docVersion: number
  readOnly: boolean
  autoOpen: boolean
  isRemoteUpdate: boolean
  chunks: Array<Buffer | null>
  receivedCount: number
}

interface ActiveSession {
  panelId: string
  sessionDir: string
  localPath: string
  fileType: string
  docVersion: number
  readOnly: boolean
  initialSha256: string
  lastKnownSha256: string
  hasLocalReadOnlyEdits: boolean
  revision: number
  latestBuffer: Buffer | null
  latestSha256: string | null
  pendingRemoteBuffer: Buffer | null
  pendingRemoteVersion: number | null
  stagedRemotePath: string | null
  watcher: FSWatcher | null
  debounceTimer: ReturnType<typeof setTimeout> | null
  suppressWatchUntil: number
  reading: boolean
  readQueued: boolean
}

export interface SessionManagerOptions {
  baseDir: string
  launcher: OsLauncher
  getDebounceMs: () => number
  onLocalChanged: (panelId: string, payload: LocalChangedPayload) => void
  onLocalError: (panelId: string, message: string) => void
  log?: (message: string) => void
  readRetryAttempts?: number
  readRetryDelayMs?: number
}

const DEFAULT_STALE_MAX_AGE_MS = 24 * 60 * 60 * 1000

export function sanitizeFileType(raw: string): string {
  const cleaned = raw.trim().replace(/^\.+/, '').toLowerCase()
  return /^[a-z0-9]{1,10}$/.test(cleaned) ? cleaned : 'bin'
}

export function isIgnoredWatchFilename(filename: string | null): boolean {
  if (!filename) return false
  const lower = filename.toLowerCase()
  if (lower.startsWith('~$') || lower.startsWith('~') || lower.startsWith('.')) return true
  if (lower.startsWith('document.remote.')) return true
  if (
    lower.endsWith('.tmp') ||
    lower.endsWith('.bak') ||
    lower.endsWith('.part') ||
    lower.endsWith('.crdownload') ||
    lower.endsWith('.lock')
  ) {
    return true
  }
  return false
}

export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

function isLockOrBusyError(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code
  return code === 'EBUSY' || code === 'EACCES' || code === 'EPERM' || code === 'ENOENT'
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function panelDirName(panelId: string): string {
  const digest = createHash('sha256').update(panelId).digest('hex').slice(0, 12)
  return `s-${digest}`
}

export class SessionManager {
  private readonly baseDir: string
  private readonly launcher: OsLauncher
  private readonly getDebounceMs: () => number
  private readonly onLocalChanged: (panelId: string, payload: LocalChangedPayload) => void
  private readonly onLocalError: (panelId: string, message: string) => void
  private readonly log: (message: string) => void
  private readonly readRetryAttempts: number
  private readonly readRetryDelayMs: number

  private readonly pending = new Map<string, PendingTransfer>()
  private readonly sessions = new Map<string, ActiveSession>()

  constructor(options: SessionManagerOptions) {
    this.baseDir = options.baseDir
    this.launcher = options.launcher
    this.getDebounceMs = options.getDebounceMs
    this.onLocalChanged = options.onLocalChanged
    this.onLocalError = options.onLocalError
    this.log = options.log ?? (() => {})
    this.readRetryAttempts = options.readRetryAttempts ?? 6
    this.readRetryDelayMs = options.readRetryDelayMs ?? 250
  }

  cleanupStaleSessions(maxAgeMs: number = DEFAULT_STALE_MAX_AGE_MS): number {
    if (!existsSync(this.baseDir)) return 0
    let removed = 0
    const now = Date.now()
    try {
      for (const entry of readdirSync(this.baseDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith('s-')) continue
        const fullPath = join(this.baseDir, entry.name)
        try {
          const st = statSync(fullPath)
          if (now - st.mtimeMs >= maxAgeMs) {
            rmSync(fullPath, { recursive: true, force: true })
            removed += 1
          }
        } catch {
          // File may still be open in an external app; skip cleanly.
        }
      }
    } catch {
      // Ignore cleanup errors on startup.
    }
    return removed
  }

  beginTransfer(panelId: string, input: BeginTransferInput): BeginTransferOutput {
    if (input.totalBytes < 0 || input.totalBytes > MAX_DOCUMENT_BYTES) {
      throw Object.assign(new Error(`File exceeds ${MAX_DOCUMENT_BYTES} bytes limit`), {
        code: 'too_large'
      })
    }
    const expectedChunks =
      input.totalBytes === 0 ? 0 : Math.ceil(input.totalBytes / UPLOAD_CHUNK_SIZE_BYTES)
    if (input.totalChunks < 0 || input.totalChunks > expectedChunks + 2) {
      throw Object.assign(new Error('Invalid chunk count'), { code: 'invalid_params' })
    }

    // Discard any superseded transfer for the same panel.
    for (const [id, tr] of this.pending) {
      if (tr.panelId === panelId) this.pending.delete(id)
    }

    const transferId = randomBytes(8).toString('hex')
    this.pending.set(transferId, {
      panelId,
      fileType: sanitizeFileType(input.fileType),
      totalBytes: input.totalBytes,
      totalChunks: input.totalChunks,
      docVersion: input.docVersion,
      readOnly: input.readOnly,
      autoOpen: input.autoOpen,
      isRemoteUpdate: input.isRemoteUpdate,
      chunks: new Array<Buffer | null>(input.totalChunks).fill(null),
      receivedCount: 0
    })

    return { transferId, chunkSizeBytes: UPLOAD_CHUNK_SIZE_BYTES }
  }

  receiveChunk(panelId: string, input: SendChunkInput): SendChunkOutput {
    const tr = this.pending.get(input.transferId)
    if (!tr || tr.panelId !== panelId) {
      throw Object.assign(new Error('Unknown or expired transfer'), { code: 'invalid_params' })
    }
    if (input.index < 0 || input.index >= tr.totalChunks) {
      throw Object.assign(new Error('Chunk index out of range'), { code: 'invalid_params' })
    }
    if (tr.chunks[input.index] === null) {
      tr.receivedCount += 1
    }
    tr.chunks[input.index] = Buffer.from(input.dataBase64, 'base64')
    return { received: tr.receivedCount }
  }

  async commitTransfer(panelId: string, transferId: string): Promise<CommitTransferOutput> {
    const tr = this.pending.get(transferId)
    if (!tr || tr.panelId !== panelId) {
      throw Object.assign(new Error('Unknown or expired transfer'), { code: 'invalid_params' })
    }
    this.pending.delete(transferId)

    if (tr.receivedCount !== tr.totalChunks) {
      throw Object.assign(
        new Error(`Incomplete transfer (${tr.receivedCount}/${tr.totalChunks} chunks)`),
        { code: 'invalid_params' }
      )
    }

    const buffers = tr.chunks.map((c) => c ?? Buffer.alloc(0))
    const fullBuffer = buffers.length > 0 ? Buffer.concat(buffers) : Buffer.alloc(0)
    if (fullBuffer.length > MAX_DOCUMENT_BYTES) {
      throw Object.assign(new Error('Document exceeds 64 MiB limit'), { code: 'too_large' })
    }

    const hash = sha256Hex(fullBuffer)
    const sessionDir = join(this.baseDir, panelDirName(panelId))
    mkdirSync(sessionDir, { recursive: true })
    const localPath = join(sessionDir, `document.${tr.fileType}`)

    let session = this.sessions.get(panelId)
    if (!session) {
      session = {
        panelId,
        sessionDir,
        localPath,
        fileType: tr.fileType,
        docVersion: tr.docVersion,
        readOnly: tr.readOnly,
        initialSha256: hash,
        lastKnownSha256: hash,
        hasLocalReadOnlyEdits: false,
        revision: 0,
        latestBuffer: null,
        latestSha256: null,
        pendingRemoteBuffer: null,
        pendingRemoteVersion: null,
        stagedRemotePath: null,
        watcher: null,
        debounceTimer: null,
        suppressWatchUntil: 0,
        reading: false,
        readQueued: false
      }
      this.sessions.set(panelId, session)
    } else {
      session.docVersion = tr.docVersion
      session.readOnly = tr.readOnly
      if (session.localPath !== localPath) {
        this.stopWatcher(session)
        session.localPath = localPath
        session.fileType = tr.fileType
      }
    }

    let deferredLocked = false
    let stagedRemotePath: string | null = null
    const alreadySameFile =
      existsSync(localPath) && session.lastKnownSha256 === hash && tr.isRemoteUpdate

    if (!alreadySameFile) {
      session.suppressWatchUntil = Date.now() + 900
      try {
        writeFileSync(localPath, fullBuffer)
        session.initialSha256 = hash
        session.lastKnownSha256 = hash
        session.hasLocalReadOnlyEdits = false
        session.pendingRemoteBuffer = null
        session.pendingRemoteVersion = null
        session.stagedRemotePath = null
      } catch (err) {
        if (tr.isRemoteUpdate && isLockOrBusyError(err)) {
          // On Windows, Word/Excel holds an exclusive write lock on the open file.
          // Stage the incoming remote version alongside it so no data is lost.
          deferredLocked = true
          stagedRemotePath = join(sessionDir, `document.remote.${tr.fileType}`)
          try {
            writeFileSync(stagedRemotePath, fullBuffer)
          } catch {
            stagedRemotePath = null
          }
          session.pendingRemoteBuffer = fullBuffer
          session.pendingRemoteVersion = tr.docVersion
          session.stagedRemotePath = stagedRemotePath
        } else {
          throw err
        }
      }
    }

    if (!session.watcher) {
      this.startWatcher(session)
    }

    let opened = false
    let openError: string | null = null
    if (tr.autoOpen && !tr.isRemoteUpdate) {
      const launchRes = await this.launcher.openFile(localPath)
      opened = launchRes.ok
      openError = launchRes.error
    }

    return {
      localPath,
      sha256: hash,
      sizeBytes: fullBuffer.length,
      docVersion: tr.docVersion,
      readOnly: tr.readOnly,
      opened,
      openError,
      deferredLocked,
      stagedRemotePath
    }
  }

  async applyPendingRemote(panelId: string): Promise<CommitTransferOutput> {
    const session = this.sessions.get(panelId)
    if (!session || !session.pendingRemoteBuffer) {
      throw Object.assign(new Error('No pending remote update for this tab'), {
        code: 'invalid_params'
      })
    }
    const buf = session.pendingRemoteBuffer
    const hash = sha256Hex(buf)
    session.suppressWatchUntil = Date.now() + 900
    try {
      writeFileSync(session.localPath, buf)
      session.lastKnownSha256 = hash
      session.pendingRemoteBuffer = null
      session.pendingRemoteVersion = null
      if (session.stagedRemotePath) {
        try {
          rmSync(session.stagedRemotePath, { force: true })
        } catch {
          // Best-effort cleanup of staged copy.
        }
      }
      session.stagedRemotePath = null
      return {
        localPath: session.localPath,
        sha256: hash,
        sizeBytes: buf.length,
        docVersion: session.docVersion,
        readOnly: session.readOnly,
        opened: false,
        openError: null,
        deferredLocked: false,
        stagedRemotePath: null
      }
    } catch (err) {
      if (isLockOrBusyError(err)) {
        return {
          localPath: session.localPath,
          sha256: hash,
          sizeBytes: buf.length,
          docVersion: session.docVersion,
          readOnly: session.readOnly,
          opened: false,
          openError: 'File is still locked by the external app. Close it first and try again.',
          deferredLocked: true,
          stagedRemotePath: session.stagedRemotePath
        }
      }
      throw err
    }
  }

  async prepareSnapshot(panelId: string): Promise<SnapshotInfoOutput> {
    const session = this.sessions.get(panelId)
    if (!session || !existsSync(session.localPath)) {
      throw Object.assign(new Error('Local cached file is not available'), {
        code: 'invalid_params'
      })
    }
    const buf = await this.readFileWithRetry(session.localPath)
    if (!buf) {
      throw Object.assign(new Error('File is currently locked by the external app'), {
        code: 'action_failed'
      })
    }
    if (buf.length > MAX_DOCUMENT_BYTES) {
      throw Object.assign(new Error('File exceeds 64 MiB limit'), { code: 'too_large' })
    }
    session.revision += 1
    session.latestBuffer = buf
    session.latestSha256 = sha256Hex(buf)
    const totalChunks = Math.max(1, Math.ceil(buf.length / DOWNLOAD_CHUNK_SIZE_BYTES))
    return {
      revision: session.revision,
      sizeBytes: buf.length,
      totalChunks,
      fileType: session.fileType
    }
  }

  readChunk(panelId: string, revision: number, index: number): ReadChunkOutput {
    const session = this.sessions.get(panelId)
    if (!session || !session.latestBuffer || session.revision !== revision) {
      throw Object.assign(new Error('Requested revision is no longer current'), {
        code: 'conflict'
      })
    }
    const totalChunks = Math.max(1, Math.ceil(session.latestBuffer.length / DOWNLOAD_CHUNK_SIZE_BYTES))
    if (index < 0 || index >= totalChunks) {
      throw Object.assign(new Error('Chunk index out of range'), { code: 'invalid_params' })
    }
    const start = index * DOWNLOAD_CHUNK_SIZE_BYTES
    const end = Math.min(start + DOWNLOAD_CHUNK_SIZE_BYTES, session.latestBuffer.length)
    const slice = session.latestBuffer.subarray(start, end)
    return {
      revision,
      index,
      totalChunks,
      dataBase64: slice.toString('base64')
    }
  }

  ackSync(panelId: string, revision: number, sha256: string): { ok: true } {
    const session = this.sessions.get(panelId)
    if (session && session.revision === revision) {
      session.lastKnownSha256 = sha256
    }
    return { ok: true }
  }

  async openExternal(panelId: string, openStagedRemote = false): Promise<ActionResult> {
    const session = this.sessions.get(panelId)
    if (!session) {
      return { ok: false, error: 'Session not initialized yet' }
    }
    const target = openStagedRemote && session.stagedRemotePath ? session.stagedRemotePath : session.localPath
    if (!existsSync(target)) {
      return { ok: false, error: 'Local cached file no longer exists' }
    }
    return this.launcher.openFile(target)
  }

  async revealInFolder(panelId: string): Promise<ActionResult> {
    const session = this.sessions.get(panelId)
    if (!session) {
      return { ok: false, error: 'Session not initialized yet' }
    }
    return this.launcher.revealInFolder(session.localPath)
  }

  closeSession(panelId: string): { ok: true } {
    for (const [id, tr] of this.pending) {
      if (tr.panelId === panelId) this.pending.delete(id)
    }
    const session = this.sessions.get(panelId)
    if (!session) return { ok: true }
    this.sessions.delete(panelId)
    this.stopWatcher(session)
    // Preserve edited local copies for read-only tabs so closing the tab never wipes out user edits.
    if (session.readOnly && session.hasLocalReadOnlyEdits) {
      this.log(`preserving edited read-only cache folder: ${session.sessionDir}`)
      return { ok: true }
    }
    try {
      rmSync(session.sessionDir, { recursive: true, force: true })
    } catch {
      // External app may still hold the file open; stale cleanup will remove it later.
    }
    return { ok: true }
  }

  cleanupAll(): void {
    for (const panelId of [...this.sessions.keys()]) {
      this.closeSession(panelId)
    }
    this.pending.clear()
  }

  private startWatcher(session: ActiveSession): void {
    try {
      const watcher = watch(session.sessionDir, { persistent: false }, (_eventType, filename) => {
        if (isIgnoredWatchFilename(filename)) return
        if (Date.now() < session.suppressWatchUntil) return
        this.scheduleRead(session)
      })
      watcher.on('error', (err) => {
        this.log(`watch error (${session.panelId}): ${err.message}`)
        this.onLocalError(session.panelId, `File watcher stopped: ${err.message}`)
      })
      session.watcher = watcher
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.log(`failed to start watcher (${session.panelId}): ${msg}`)
      this.onLocalError(session.panelId, `Unable to watch local cache: ${msg}`)
    }
  }

  private stopWatcher(session: ActiveSession): void {
    if (session.debounceTimer) {
      clearTimeout(session.debounceTimer)
      session.debounceTimer = null
    }
    if (session.watcher) {
      try {
        session.watcher.close()
      } catch {
        // Ignore close errors.
      }
      session.watcher = null
    }
  }

  private scheduleRead(session: ActiveSession): void {
    if (session.debounceTimer) clearTimeout(session.debounceTimer)
    const delay = Math.min(3000, Math.max(200, this.getDebounceMs()))
    session.debounceTimer = setTimeout(() => {
      session.debounceTimer = null
      void this.inspectLocalFile(session)
    }, delay)
  }

  private async inspectLocalFile(session: ActiveSession): Promise<void> {
    if (session.reading) {
      session.readQueued = true
      return
    }
    session.reading = true
    try {
      const buf = await this.readFileWithRetry(session.localPath)
      if (!buf || buf.length === 0) return
      if (buf.length > MAX_DOCUMENT_BYTES) {
        this.onLocalError(session.panelId, 'Local file grew beyond Orca 64 MiB binary save limit.')
        return
      }
      const hash = sha256Hex(buf)
      if (hash === session.lastKnownSha256) return

      session.revision += 1
      session.latestBuffer = buf
      session.latestSha256 = hash
      session.lastKnownSha256 = hash
      if (session.readOnly && hash !== session.initialSha256) {
        session.hasLocalReadOnlyEdits = true
      }

      const totalChunks = Math.max(1, Math.ceil(buf.length / DOWNLOAD_CHUNK_SIZE_BYTES))
      this.onLocalChanged(session.panelId, {
        revision: session.revision,
        sha256: hash,
        sizeBytes: buf.length,
        totalChunks,
        modifiedAt: Date.now(),
        readOnly: session.readOnly
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.log(`read changed file failed (${session.panelId}): ${msg}`)
    } finally {
      session.reading = false
      if (session.readQueued) {
        session.readQueued = false
        this.scheduleRead(session)
      }
    }
  }

  private async readFileWithRetry(filePath: string): Promise<Buffer | null> {
    for (let attempt = 0; attempt < this.readRetryAttempts; attempt += 1) {
      try {
        return readFileSync(filePath)
      } catch (err) {
        if (!isLockOrBusyError(err) || attempt === this.readRetryAttempts - 1) {
          return null
        }
        await sleep(this.readRetryDelayMs)
      }
    }
    return null
  }
}
