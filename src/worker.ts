import { statSync } from 'node:fs'
import type { OrcaWorkerApi } from 'orca/worker'
import { createClipboardReader, type ClipboardReader } from './clipboard'
import { createOsLauncher, type OsLauncher } from './os-launcher'
import { resolveTargetPath } from './path-mapper'

const STATUS_ITEM_ID = 'open-host-file'
const DEFAULT_STATUS_TEXT = 'Host Open'
const STATUS_RESET_MS = 4000

export interface WorkerDeps {
  clipboard?: ClipboardReader
  launcher?: OsLauncher
  checkExists?: (targetPath: string) => { exists: boolean; isFile: boolean; error?: string }
  platform?: string
}

let resetTimer: ReturnType<typeof setTimeout> | null = null

function defaultCheckExists(targetPath: string): { exists: boolean; isFile: boolean; error?: string } {
  // smb:// URLs on macOS/Linux are handed to OS directly.
  if (targetPath.startsWith('smb://')) {
    return { exists: true, isFile: true }
  }
  try {
    const st = statSync(targetPath)
    return { exists: true, isFile: st.isFile() }
  } catch (err) {
    return {
      exists: false,
      isFile: false,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

function truncate(text: string, maxLen: number): string {
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text
}

export function createWorkerActivate(deps: WorkerDeps = {}) {
  return async function activate(orca: OrcaWorkerApi): Promise<void> {
    const clipboard = deps.clipboard ?? createClipboardReader(deps.platform)
    const launcher = deps.launcher ?? createOsLauncher(deps.platform)
    const checkExists = deps.checkExists ?? defaultCheckExists
    const platform = deps.platform ?? process.platform

    const flashStatus = (text: string, tone: 'neutral' | 'success' | 'warning' | 'danger', tooltip?: string) => {
      if (resetTimer) clearTimeout(resetTimer)
      void orca.host
        .call('statusBar.update', {
          id: STATUS_ITEM_ID,
          text: truncate(text, 28),
          tone,
          tooltip: tooltip ?? text
        })
        .catch(() => {})
      resetTimer = setTimeout(() => {
        resetTimer = null
        void orca.host
          .call('statusBar.update', {
            id: STATUS_ITEM_ID,
            text: DEFAULT_STATUS_TEXT,
            tone: 'neutral',
            tooltip: 'Open copied remote host file path in local app via Tailscale SMB (Alt+Shift+O)'
          })
          .catch(() => {})
      }, STATUS_RESET_MS)
    }

    const handleClipboardAction = async (mode: 'open' | 'reveal'): Promise<string> => {
      const settings = await orca.settings.get()
      const hostAddress = typeof settings.hostAddress === 'string' ? settings.hostAddress : ''
      const pathMappingsRaw = typeof settings.pathMappings === 'string' ? settings.pathMappings : ''
      const allowedExtensionsRaw =
        typeof settings.allowedExtensions === 'string' ? settings.allowedExtensions : ''

      let clipText = ''
      try {
        clipText = await clipboard.readText()
      } catch (err) {
        const msg = `Failed to read clipboard: ${err instanceof Error ? err.message : String(err)}`
        orca.log(msg)
        flashStatus('Clipboard err', 'danger', msg)
        return msg
      }

      const resolved = resolveTargetPath({
        clipboardText: clipText,
        hostAddress,
        pathMappingsRaw,
        allowedExtensionsRaw,
        platform
      })

      if (!resolved.ok) {
        flashStatus(resolved.code === 'blocked_extension' ? 'Blocked' : 'Not mapped', 'warning', resolved.message)
        return resolved.message
      }

      const stat = checkExists(resolved.targetPath)
      if (!stat.exists || !stat.isFile) {
        const msg = stat.exists
          ? `Target is not a file: ${resolved.targetPath}`
          : `File not reachable via SMB: ${resolved.targetPath}`
        orca.log(`${msg}${stat.error ? ` (${stat.error})` : ''}`)
        flashStatus('Unreachable', 'warning', msg)
        return msg
      }

      const launchRes =
        mode === 'open'
          ? await launcher.openFile(resolved.targetPath)
          : await launcher.revealInFolder(resolved.targetPath)

      if (!launchRes.ok) {
        const msg = `Launch failed: ${launchRes.error ?? 'unknown error'}`
        orca.log(msg)
        flashStatus('Launch failed', 'danger', msg)
        return msg
      }

      const label = mode === 'open' ? `Opened: ${resolved.fileName}` : `Revealed: ${resolved.fileName}`
      flashStatus(label, 'success', resolved.targetPath)
      return `${label} (${resolved.targetPath})`
    }

    orca.commands.register('localOpen.openFromClipboard', () => handleClipboardAction('open'))
    orca.commands.register('localOpen.revealFromClipboard', () => handleClipboardAction('reveal'))
  }
}

export default createWorkerActivate()

export function deactivate(): void {
  if (resetTimer) {
    clearTimeout(resetTimer)
    resetTimer = null
  }
}
