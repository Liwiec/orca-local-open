import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { createOsLauncher } from './os-launcher'
import { SessionManager } from './session-manager'

const DEFAULT_DEBOUNCE_MS = 500

let activeManager: SessionManager | null = null

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  let watchDebounceMs = DEFAULT_DEBOUNCE_MS
  let notifyOnSync = true

  const loadSettings = async () => {
    try {
      const all = await orca.settings.get()
      if (typeof all.watchDebounceMs === 'number' && Number.isFinite(all.watchDebounceMs)) {
        watchDebounceMs = Math.min(3000, Math.max(200, Math.round(all.watchDebounceMs)))
      }
      if (typeof all.notifyOnSync === 'boolean') {
        notifyOnSync = all.notifyOnSync
      }
    } catch (err) {
      orca.log(`settings read skipped: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  await loadSettings()
  orca.settings.onDidChange(() => {
    void loadSettings()
  })

  const baseDir = join(tmpdir(), 'orca-local-open')
  const manager = new SessionManager({
    baseDir,
    launcher: createOsLauncher(),
    getDebounceMs: () => watchDebounceMs,
    log: (msg) => orca.log(msg),
    onLocalChanged: (panelId, payload) => {
      orca.panels.post('local.changed', payload, { panel: panelId })
      if (notifyOnSync && !payload.readOnly) {
        const shortcut = process.platform === 'darwin' ? 'Cmd+S' : 'Ctrl+S'
        void orca.host
          .call('notifications.show', {
            title: 'Local Open: Changes Ready to Save',
            body: `Local edits synced into Orca. Press ${shortcut} in the file tab to write back to the remote host.`
          })
          .catch(() => {})
      }
    },
    onLocalError: (panelId, message) => {
      orca.panels.post('local.error', { message }, { panel: panelId })
    }
  })

  activeManager = manager
  const cleaned = manager.cleanupStaleSessions()
  if (cleaned > 0) {
    orca.log(`cleaned ${cleaned} stale cache folder(s)`)
  }

  orca.panels.handle('session.begin', (input, context) => {
    return manager.beginTransfer(context.panel.id, input)
  })

  orca.panels.handle('session.chunk', (input, context) => {
    return manager.receiveChunk(context.panel.id, input)
  })

  orca.panels.handle('session.commit', (input, context) => {
    return manager.commitTransfer(context.panel.id, input.transferId)
  })

  orca.panels.handle('session.readChunk', (input, context) => {
    return manager.readChunk(context.panel.id, input.revision, input.index)
  })

  orca.panels.handle('session.prepareSnapshot', (_input, context) => {
    return manager.prepareSnapshot(context.panel.id)
  })

  orca.panels.handle('session.ackSync', (input, context) => {
    return manager.ackSync(context.panel.id, input.revision, input.sha256)
  })

  orca.panels.handle('session.openExternal', (input, context) => {
    return manager.openExternal(context.panel.id, Boolean(input?.openStagedRemote))
  })

  orca.panels.handle('session.revealInFolder', (_input, context) => {
    return manager.revealInFolder(context.panel.id)
  })

  orca.panels.handle('session.applyPendingRemote', (_input, context) => {
    return manager.applyPendingRemote(context.panel.id)
  })

  orca.panels.handle('session.close', (_input, context) => {
    return manager.closeSession(context.panel.id)
  })
}

export function deactivate(): void {
  activeManager?.cleanupAll()
  activeManager = null
}
