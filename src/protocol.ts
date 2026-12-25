/**
 * Orca's frame → host `plugin.request` input lane caps messages at 64 KiB (`PANEL_MESSAGE_MAX_BYTES`).
 * 42 KiB raw bytes (multiple of 3) encodes to 56 KiB base64, leaving ~8 KiB headroom for JSON fields.
 */
export const UPLOAD_CHUNK_SIZE_BYTES = 42 * 1024
/** Worker → editor `plugin.request` answers allow up to 1 MiB (`PLUGIN_PANEL_RESULT_MAX_BYTES`). */
export const DOWNLOAD_CHUNK_SIZE_BYTES = 512 * 1024
export const MAX_DOCUMENT_BYTES = 64 * 1024 * 1024 // Orca binary customEditor cap (64 MiB)

export type SessionPhase =
  | 'loading'
  | 'watching'
  | 'dirty-synced'
  | 'remote-updated'
  | 'remote-locked'
  | 'conflict'
  | 'readonly'
  | 'readonly-edited'
  | 'error'

export interface BeginTransferInput {
  fileType: string
  totalBytes: number
  totalChunks: number
  docVersion: number
  readOnly: boolean
  autoOpen: boolean
  /** True when Orca pushed a newer remote version after the session was already open. */
  isRemoteUpdate: boolean
}

export interface BeginTransferOutput {
  transferId: string
  chunkSizeBytes: number
}

export interface SendChunkInput {
  transferId: string
  index: number
  dataBase64: string
}

export interface SendChunkOutput {
  received: number
}

export interface CommitTransferInput {
  transferId: string
}

export interface CommitTransferOutput {
  localPath: string
  sha256: string
  sizeBytes: number
  docVersion: number
  readOnly: boolean
  opened: boolean
  openError: string | null
  /** True when the remote update could not overwrite a file currently locked by Word/Excel. */
  deferredLocked: boolean
  stagedRemotePath: string | null
}

export interface ReadChunkInput {
  revision: number
  index: number
}

export interface ReadChunkOutput {
  revision: number
  index: number
  totalChunks: number
  dataBase64: string
}

export interface AckSyncInput {
  revision: number
  sha256: string
}

export interface ActionResult {
  ok: boolean
  error: string | null
}

export interface LocalChangedPayload {
  revision: number
  sha256: string
  sizeBytes: number
  totalChunks: number
  modifiedAt: number
  readOnly: boolean
}

export interface SnapshotInfoOutput {
  revision: number
  sizeBytes: number
  totalChunks: number
  fileType: string
}

export interface LocalErrorPayload {
  message: string
}

declare module 'orca' {
  interface PluginRequests {
    'session.begin': { input: BeginTransferInput; output: BeginTransferOutput }
    'session.chunk': { input: SendChunkInput; output: SendChunkOutput }
    'session.commit': { input: CommitTransferInput; output: CommitTransferOutput }
    'session.readChunk': { input: ReadChunkInput; output: ReadChunkOutput }
    'session.prepareSnapshot': { input: Record<string, never> | undefined; output: SnapshotInfoOutput }
    'session.ackSync': { input: AckSyncInput; output: { ok: true } }
    'session.openExternal': { input: { openStagedRemote?: boolean } | undefined; output: ActionResult }
    'session.revealInFolder': { input: Record<string, never> | undefined; output: ActionResult }
    'session.applyPendingRemote': { input: Record<string, never> | undefined; output: CommitTransferOutput }
    'session.close': { input: Record<string, never> | undefined; output: { ok: true } }
  }

  interface PluginPanelEvents {
    'local.changed': LocalChangedPayload
    'local.error': LocalErrorPayload
  }
}
