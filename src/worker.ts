import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { createOsLauncher } from './os-launcher'
import { SessionManager } from './session-manager'

const WATCH_DEBOUNCE_MS = 500

let activeManager: SessionManager | null = null

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const baseDir = join(tmpdir(), 'orca-local-open')
  const manager = new SessionManager({
    baseDir,
    launcher: createOsLauncher(),
    getDebounceMs: () => WATCH_DEBOUNCE_MS,
    log: (msg) => orca.log(msg),
    onLocalChanged: (panelId, payload) => {
      orca.panels.post('local.changed', payload, { panel: panelId })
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
