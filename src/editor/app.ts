import type { EditorDocument } from 'orca/frame'
import {
  UPLOAD_CHUNK_SIZE_BYTES,
  type CommitTransferOutput,
  type LocalChangedPayload,
  type SessionPhase
} from '../protocol'
import { base64ToUint8, concatBytes, formatFileSize, splitBytes, uint8ToBase64 } from './bytes'

interface UiStrings {
  title: string
  readOnlyBadge: string
  saveShortcut: string
  openBtn: string
  saveCopyBtn: string
  revealBtn: string
  reloadBtn: string
  applyRemoteBtn: string
  openStagedBtn: string
  loadingTitle: string
  loadingDesc: string
  watchingTitle: string
  watchingDesc: (shortcut: string) => string
  savedBackTitle: string
  savedBackDesc: string
  dirtyTitle: string
  dirtyDesc: (shortcut: string, time: string) => string
  remoteUpdatedTitle: string
  remoteUpdatedDesc: string
  remoteLockedTitle: string
  remoteLockedDesc: string
  conflictTitle: string
  conflictDesc: string
  readonlyTitle: string
  readonlyDesc: string
  readonlyEditedTitle: string
  readonlyEditedDesc: (time: string) => string
  savedCopyToast: string
  errorTitle: string
}

const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent)
const SAVE_SHORTCUT = isMac ? 'Cmd+S' : 'Ctrl+S'

function getStrings(): UiStrings {
  const zh = typeof orca !== 'undefined' && orca.locale.toLowerCase().startsWith('zh')
  if (zh) {
    return {
      title: '本机打开',
      readOnlyBadge: '只读',
      saveShortcut: SAVE_SHORTCUT,
      openBtn: '用本机软件打开',
      saveCopyBtn: '另存本地副本',
      revealBtn: '打开文件夹',
      reloadBtn: '重新拉取',
      applyRemoteBtn: '应用远程更新',
      openStagedBtn: '打开远程副本',
      loadingTitle: '正在同步到本机…',
      loadingDesc: '传输完成后自动调起本机默认软件。',
      watchingTitle: '已就绪 · 监听本机保存',
      watchingDesc: (sc) => `本机软件保存后，切回本页按 ${sc} 写回远程。`,
      savedBackTitle: '已写回远程',
      savedBackDesc: '继续监听后续本地保存。',
      dirtyTitle: '本地修改已同步，待写回远程',
      dirtyDesc: (sc, time) => `${time} 已同步，按 ${sc} 写回远程主机。`,
      remoteUpdatedTitle: '远程文件已更新',
      remoteUpdatedDesc: '本地缓存已刷新，点击打开最新版。',
      remoteLockedTitle: '远程已更新（本地文件被占用）',
      remoteLockedDesc: '关闭外部软件后点击「应用远程更新」，或先打开远程副本。',
      conflictTitle: '检测到远程冲突',
      conflictDesc: '远程文件已被外部修改，本地改动保留在缓存中，可先另存本地副本。',
      readonlyTitle: '只读模式 · 仅本机查看',
      readonlyDesc: '从右侧 Files 文件树打开工作区内文件可启用写回；本地修改可点「另存本地副本」。',
      readonlyEditedTitle: '已检测到本机修改（只读页无法回写）',
      readonlyEditedDesc: (time) => `${time} 已保留在缓存中，点击「另存本地副本」保存。`,
      savedCopyToast: '已另存到本地副本。',
      errorTitle: '打开失败'
    }
  }
  return {
    title: 'Local Open',
    readOnlyBadge: 'Read-only',
    saveShortcut: SAVE_SHORTCUT,
    openBtn: 'Open Locally',
    saveCopyBtn: 'Save Copy',
    revealBtn: 'Show Folder',
    reloadBtn: 'Reload',
    applyRemoteBtn: 'Apply Update',
    openStagedBtn: 'Open Remote Copy',
    loadingTitle: 'Syncing to local cache…',
    loadingDesc: 'Opening in your default desktop app once ready.',
    watchingTitle: 'Ready · Watching saves',
    watchingDesc: (sc) => `Save in your desktop app, then press ${sc} here to write back.`,
    savedBackTitle: 'Saved to remote host',
    savedBackDesc: 'Continuing to watch for local saves.',
    dirtyTitle: 'Local changes ready to save',
    dirtyDesc: (sc, time) => `Synced at ${time}. Press ${sc} here to write back.`,
    remoteUpdatedTitle: 'Remote file updated',
    remoteUpdatedDesc: 'Local cache refreshed. Click Open Locally to view.',
    remoteLockedTitle: 'Remote updated while file is open',
    remoteLockedDesc: 'Close the external app and click Apply Update, or open the remote copy.',
    conflictTitle: 'Remote conflict detected',
    conflictDesc: 'Remote file changed externally. Save a local copy before reloading.',
    readonlyTitle: 'Read-only · Local view',
    readonlyDesc: 'Open workspace files from Files explorer to sync back, or use Save Copy.',
    readonlyEditedTitle: 'Local edits preserved (read-only tab)',
    readonlyEditedDesc: (time) => `Saved at ${time}. Click Save Copy to keep your edited file.`,
    savedCopyToast: 'Saved local copy.',
    errorTitle: 'Open failed'
  }
}

interface ViewState {
  phase: SessionPhase
  fileType: string
  sizeBytes: number
  readOnly: boolean
  localPath: string | null
  stagedRemotePath: string | null
  lastSyncTime: string | null
  savedBackNotice: boolean
  savedCopyNotice: boolean
  progressPercent: number | null
  errorMessage: string | null
  busy: boolean
}

const state: ViewState = {
  phase: 'loading',
  fileType: '',
  sizeBytes: 0,
  readOnly: false,
  localPath: null,
  stagedRemotePath: null,
  lastSyncTime: null,
  savedBackNotice: false,
  savedCopyNotice: false,
  progressPercent: null,
  errorMessage: null,
  busy: false
}

let currentDoc: EditorDocument | null = null
let hasInitialized = false
let lastSyncedLocalSha: string | null = null
let latestLocalBuffer: ArrayBuffer | null = null
let activePullPromise: Promise<void> = Promise.resolve()
let uploadSeq = 0

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  } catch {
    return ''
  }
}

function getBannerInfo(
  s: UiStrings
): { tone: 'neutral' | 'watching' | 'dirty' | 'warn' | 'danger'; title: string; desc: string } {
  switch (state.phase) {
    case 'loading': {
      const pct = state.progressPercent !== null ? ` (${state.progressPercent}%)` : ''
      return { tone: 'neutral', title: `${s.loadingTitle}${pct}`, desc: s.loadingDesc }
    }
    case 'watching':
      if (state.savedBackNotice) {
        return { tone: 'watching', title: s.savedBackTitle, desc: s.savedBackDesc }
      }
      return { tone: 'watching', title: s.watchingTitle, desc: s.watchingDesc(s.saveShortcut) }
    case 'dirty-synced':
      return {
        tone: 'dirty',
        title: s.dirtyTitle,
        desc: s.dirtyDesc(s.saveShortcut, state.lastSyncTime ?? '')
      }
    case 'remote-updated':
      return { tone: 'warn', title: s.remoteUpdatedTitle, desc: s.remoteUpdatedDesc }
    case 'remote-locked':
      return { tone: 'warn', title: s.remoteLockedTitle, desc: state.errorMessage || s.remoteLockedDesc }
    case 'conflict':
      return { tone: 'danger', title: s.conflictTitle, desc: state.errorMessage || s.conflictDesc }
    case 'readonly':
      return { tone: 'neutral', title: s.readonlyTitle, desc: s.readonlyDesc }
    case 'readonly-edited':
      return {
        tone: 'warn',
        title: s.readonlyEditedTitle,
        desc: state.savedCopyNotice
          ? `${s.savedCopyToast} ${s.readonlyEditedDesc(state.lastSyncTime ?? '')}`
          : s.readonlyEditedDesc(state.lastSyncTime ?? '')
      }
    case 'error':
      return { tone: 'danger', title: s.errorTitle, desc: state.errorMessage ?? '' }
  }
}

function render(): void {
  const root = document.getElementById('app')
  if (!root) return
  const s = getStrings()
  const banner = getBannerInfo(s)

  root.replaceChildren()

  const card = document.createElement('section')
  card.className = 'lo-card'

  const header = document.createElement('div')
  header.className = 'lo-header'

  const titleGroup = document.createElement('div')
  titleGroup.className = 'lo-title-group'

  const badge = document.createElement('span')
  badge.className = 'lo-ext-badge'
  badge.textContent = (state.fileType || 'FILE').toUpperCase()
  titleGroup.appendChild(badge)

  const title = document.createElement('h1')
  title.className = 'lo-title'
  title.textContent = s.title
  titleGroup.appendChild(title)

  const meta = document.createElement('span')
  meta.className = 'lo-meta'
  const parts = [formatFileSize(state.sizeBytes)]
  if (state.readOnly) parts.push(s.readOnlyBadge)
  meta.textContent = parts.join(' · ')

  header.append(titleGroup, meta)
  card.appendChild(header)

  const bannerEl = document.createElement('div')
  bannerEl.className = 'lo-banner'
  bannerEl.dataset.tone = banner.tone

  const bannerTitle = document.createElement('div')
  bannerTitle.className = 'lo-banner-title'
  bannerTitle.textContent = banner.title

  const bannerDesc = document.createElement('div')
  bannerDesc.className = 'lo-banner-desc'
  bannerDesc.textContent = banner.desc

  bannerEl.append(bannerTitle, bannerDesc)
  card.appendChild(bannerEl)

  const actions = document.createElement('div')
  actions.className = 'lo-actions'

  const openBtn = document.createElement('button')
  openBtn.type = 'button'
  openBtn.className = state.phase === 'readonly-edited' ? 'lo-btn' : 'lo-btn lo-btn-primary'
  openBtn.textContent = s.openBtn
  openBtn.disabled = state.busy || !state.localPath
  openBtn.addEventListener('click', () => {
    void handleOpenExternal(false)
  })
  actions.appendChild(openBtn)

  const showSaveCopy =
    typeof orca !== 'undefined' &&
    Boolean(orca.files?.saveAs) &&
    (state.readOnly || state.phase === 'conflict' || state.phase === 'readonly-edited')
  if (showSaveCopy) {
    const saveCopyBtn = document.createElement('button')
    saveCopyBtn.type = 'button'
    saveCopyBtn.className = state.phase === 'readonly-edited' ? 'lo-btn lo-btn-primary' : 'lo-btn'
    saveCopyBtn.textContent = s.saveCopyBtn
    saveCopyBtn.disabled = state.busy || (!latestLocalBuffer && !currentDoc)
    saveCopyBtn.addEventListener('click', () => {
      void handleSaveLocalCopy()
    })
    actions.appendChild(saveCopyBtn)
  }

  if (state.phase === 'remote-locked') {
    const applyBtn = document.createElement('button')
    applyBtn.type = 'button'
    applyBtn.className = 'lo-btn'
    applyBtn.textContent = s.applyRemoteBtn
    applyBtn.disabled = state.busy
    applyBtn.addEventListener('click', () => {
      void handleApplyPendingRemote()
    })
    actions.appendChild(applyBtn)

    if (state.stagedRemotePath) {
      const stagedBtn = document.createElement('button')
      stagedBtn.type = 'button'
      stagedBtn.className = 'lo-btn'
      stagedBtn.textContent = s.openStagedBtn
      stagedBtn.disabled = state.busy
      stagedBtn.addEventListener('click', () => {
        void handleOpenExternal(true)
      })
      actions.appendChild(stagedBtn)
    }
  }

  const revealBtn = document.createElement('button')
  revealBtn.type = 'button'
  revealBtn.className = 'lo-btn'
  revealBtn.textContent = s.revealBtn
  revealBtn.disabled = state.busy || !state.localPath
  revealBtn.addEventListener('click', () => {
    void handleReveal()
  })
  actions.appendChild(revealBtn)

  if (state.phase === 'error' || state.phase === 'conflict' || state.phase === 'remote-updated') {
    const reloadBtn = document.createElement('button')
    reloadBtn.type = 'button'
    reloadBtn.className = 'lo-btn'
    reloadBtn.textContent = s.reloadBtn
    reloadBtn.disabled = state.busy || !currentDoc
    reloadBtn.addEventListener('click', () => {
      if (currentDoc) void syncDocToLocal(currentDoc, { forceAutoOpen: false, isRemoteUpdate: true })
    })
    actions.appendChild(reloadBtn)
  }

  card.appendChild(actions)
  root.appendChild(card)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function requestWithRetry<K extends keyof import('orca').PluginRequests>(
  name: K,
  input: import('orca').PluginRequestInput<K>
): Promise<import('orca').PluginRequestOutput<K>> {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    try {
      return await (orca.plugin.request as (
        n: K,
        i: unknown
      ) => Promise<import('orca').PluginRequestOutput<K>>)(name, input)
    } catch (err) {
      const hostErr = err as { code?: string; retryAfterMs?: number } | null
      if (hostErr?.code === 'rate_limited' && attempt < 24) {
        const waitMs = Math.min(10_000, Math.max(250, (hostErr.retryAfterMs ?? 500) + 120))
        await sleep(waitMs)
        continue
      }
      throw err
    }
  }
  throw new Error('Request rate limit retries exhausted')
}

async function readAutoOpenSetting(): Promise<boolean> {
  try {
    const val = await orca.settings.get('autoOpenOnTab')
    return typeof val === 'boolean' ? val : true
  } catch {
    return true
  }
}

async function syncDocToLocal(
  doc: EditorDocument,
  opts: { forceAutoOpen?: boolean; isRemoteUpdate: boolean }
): Promise<void> {
  if (doc.content.kind !== 'bytes') {
    state.phase = 'error'
    state.errorMessage = 'Expected binary document content.'
    render()
    return
  }

  const seq = ++uploadSeq
  const bytes = new Uint8Array(doc.content.bytes)
  state.fileType = (doc.fileType || 'bin').replace(/^\.+/, '')
  state.sizeBytes = bytes.byteLength
  state.readOnly = doc.readOnly
  state.busy = true
  state.progressPercent = null
  state.errorMessage = null
  if (!hasInitialized) {
    state.phase = 'loading'
  }
  render()

  try {
    const autoOpen =
      opts.forceAutoOpen !== undefined
        ? opts.forceAutoOpen
        : !opts.isRemoteUpdate && (await readAutoOpenSetting())

    const chunks = splitBytes(bytes, UPLOAD_CHUNK_SIZE_BYTES)
    const { transferId } = await requestWithRetry('session.begin', {
      fileType: state.fileType,
      totalBytes: bytes.byteLength,
      totalChunks: chunks.length,
      docVersion: doc.version,
      readOnly: doc.readOnly,
      autoOpen,
      isRemoteUpdate: opts.isRemoteUpdate
    })

    for (let i = 0; i < chunks.length; i += 1) {
      if (seq !== uploadSeq) return
      await requestWithRetry('session.chunk', {
        transferId,
        index: i,
        dataBase64: uint8ToBase64(chunks[i])
      })
      if (chunks.length > 4) {
        const pct = Math.min(99, Math.round(((i + 1) / chunks.length) * 100))
        if (pct !== state.progressPercent) {
          state.progressPercent = pct
          render()
        }
      }
    }

    if (seq !== uploadSeq) return
    const result: CommitTransferOutput = await requestWithRetry('session.commit', { transferId })
    if (seq !== uploadSeq) return

    hasInitialized = true
    state.localPath = result.localPath
    state.stagedRemotePath = result.stagedRemotePath
    state.sizeBytes = result.sizeBytes
    state.savedCopyNotice = false
    state.progressPercent = null
    state.busy = false
    if (!result.deferredLocked) {
      latestLocalBuffer = bytes.slice().buffer
    }

    if (result.deferredLocked) {
      state.phase = 'remote-locked'
      state.errorMessage = result.openError
    } else if (result.openError) {
      state.phase = 'error'
      state.errorMessage = result.openError
    } else if (doc.readOnly) {
      state.phase = 'readonly'
    } else if (opts.isRemoteUpdate && lastSyncedLocalSha && result.sha256 === lastSyncedLocalSha) {
      lastSyncedLocalSha = null
      state.savedBackNotice = true
      state.phase = 'watching'
    } else if (opts.isRemoteUpdate) {
      lastSyncedLocalSha = null
      state.savedBackNotice = false
      state.phase = 'remote-updated'
    } else {
      state.savedBackNotice = false
      state.phase = 'watching'
    }
    render()
  } catch (err) {
    if (seq !== uploadSeq) return
    state.busy = false
    state.progressPercent = null
    state.phase = 'error'
    state.errorMessage = err instanceof Error ? err.message : String(err)
    render()
  }
}

async function pullLocalChange(payload: LocalChangedPayload): Promise<void> {
  if (!currentDoc || !orca.document) return

  try {
    const received: Uint8Array[] = []
    for (let i = 0; i < payload.totalChunks; i += 1) {
      const chunk = await requestWithRetry('session.readChunk', {
        revision: payload.revision,
        index: i
      })
      received.push(base64ToUint8(chunk.dataBase64))
    }

    const buffer = concatBytes(received)
    latestLocalBuffer = buffer

    if (currentDoc.readOnly || payload.readOnly) {
      state.sizeBytes = payload.sizeBytes
      state.lastSyncTime = formatTime(payload.modifiedAt)
      state.savedCopyNotice = false
      state.errorMessage = null
      state.phase = 'readonly-edited'
      render()
      return
    }

    await orca.document.applyEdit({
      baseVersion: currentDoc.version,
      content: { kind: 'bytes', bytes: buffer }
    })

    await requestWithRetry('session.ackSync', {
      revision: payload.revision,
      sha256: payload.sha256
    })

    lastSyncedLocalSha = payload.sha256
    state.sizeBytes = payload.sizeBytes
    state.lastSyncTime = formatTime(payload.modifiedAt)
    state.savedBackNotice = false
    state.errorMessage = null
    state.phase = 'dirty-synced'
    render()
  } catch (err) {
    const code = (err as { code?: string } | null)?.code
    if (code === 'conflict') {
      state.phase = 'conflict'
      state.errorMessage = null
      render()
      return
    }
    if (code === 'not_permitted') {
      state.phase = 'readonly'
      render()
      return
    }
    state.phase = 'error'
    state.errorMessage = err instanceof Error ? err.message : String(err)
    render()
  }
}

async function handleOpenExternal(openStagedRemote: boolean): Promise<void> {
  state.busy = true
  state.errorMessage = null
  render()
  try {
    const res = await requestWithRetry('session.openExternal', { openStagedRemote })
    state.busy = false
    if (!res.ok) {
      state.errorMessage = res.error ?? 'Failed to open external app'
      state.phase = 'error'
    } else if (state.phase === 'remote-updated') {
      state.phase = state.readOnly ? 'readonly' : 'watching'
    }
    render()
  } catch (err) {
    state.busy = false
    state.phase = 'error'
    state.errorMessage = err instanceof Error ? err.message : String(err)
    render()
  }
}

async function handleSaveLocalCopy(): Promise<void> {
  if (!orca.files?.saveAs) return
  const ext = (state.fileType || 'bin').replace(/^\.+/, '')
  const data =
    latestLocalBuffer ??
    (currentDoc && currentDoc.content.kind === 'bytes' ? currentDoc.content.bytes : null)
  if (!data) return
  try {
    const res = await orca.files.saveAs({
      suggestedName: `document.${ext}`,
      data
    })
    if (res.status === 'saved') {
      state.savedCopyNotice = true
      render()
    }
  } catch (err) {
    state.errorMessage = err instanceof Error ? err.message : String(err)
    state.phase = 'error'
    render()
  }
}

async function handleReveal(): Promise<void> {
  try {
    const res = await requestWithRetry('session.revealInFolder', {})
    if (!res.ok && res.error) {
      state.errorMessage = res.error
      state.phase = 'error'
      render()
    }
  } catch (err) {
    state.errorMessage = err instanceof Error ? err.message : String(err)
    state.phase = 'error'
    render()
  }
}

async function handleApplyPendingRemote(): Promise<void> {
  state.busy = true
  render()
  try {
    const res = await requestWithRetry('session.applyPendingRemote', {})
    state.busy = false
    if (res.deferredLocked) {
      state.phase = 'remote-locked'
      state.errorMessage = res.openError
    } else {
      state.stagedRemotePath = null
      state.errorMessage = null
      state.phase = 'remote-updated'
    }
    render()
  } catch (err) {
    state.busy = false
    state.phase = 'error'
    state.errorMessage = err instanceof Error ? err.message : String(err)
    render()
  }
}

function bootstrap(): void {
  render()

  if (!orca.document) {
    state.phase = 'error'
    state.errorMessage = 'Document API is unavailable in this view.'
    render()
    return
  }

  orca.document.onDidChange((doc) => {
    const isRemoteUpdate = hasInitialized
    currentDoc = doc
    void syncDocToLocal(doc, { isRemoteUpdate })
  })

  orca.on('editor.flush', async () => {
    await activePullPromise
    if (state.phase === 'dirty-synced') {
      state.savedBackNotice = true
      state.phase = 'watching'
      render()
    }
  })

  orca.plugin.on('local.changed', (payload) => {
    activePullPromise = activePullPromise
      .catch(() => {})
      .then(() => pullLocalChange(payload))
  })

  orca.plugin.on('local.error', (payload) => {
    state.phase = 'error'
    state.errorMessage = payload.message
    render()
  })

  window.addEventListener('pagehide', () => {
    void orca.plugin.request('session.close', {}).catch(() => {})
  })
}

bootstrap()
