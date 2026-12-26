import { spawn } from 'node:child_process'
import { dirname } from 'node:path'

export interface LaunchCommand {
  command: string
  args: string[]
}

export interface ActionResult {
  ok: boolean
  error: string | null
}

export interface OsLauncher {
  openFile(filePath: string): Promise<ActionResult>
  revealInFolder(filePath: string): Promise<ActionResult>
}

export function buildOpenCommand(platform: string, filePath: string): LaunchCommand {
  if (platform === 'win32') {
    return { command: 'explorer.exe', args: [filePath] }
  }
  if (platform === 'darwin') {
    return { command: 'open', args: [filePath] }
  }
  return { command: 'xdg-open', args: [filePath] }
}

export function buildRevealCommand(platform: string, filePath: string): LaunchCommand {
  if (platform === 'win32') {
    return { command: 'explorer.exe', args: [`/select,${filePath}`] }
  }
  if (platform === 'darwin') {
    return { command: 'open', args: ['-R', filePath] }
  }
  return { command: 'xdg-open', args: [dirname(filePath)] }
}

function runDetached(cmd: LaunchCommand): Promise<ActionResult> {
  return new Promise((resolve) => {
    let settled = false
    const done = (result: ActionResult) => {
      if (settled) return
      settled = true
      resolve(result)
    }

    try {
      const child = spawn(cmd.command, cmd.args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      })
      child.on('error', (err) => {
        done({ ok: false, error: err.message })
      })
      child.on('spawn', () => {
        child.unref()
        done({ ok: true, error: null })
      })
    } catch (err) {
      done({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })
}

export function createOsLauncher(platform: string = process.platform): OsLauncher {
  return {
    openFile(filePath: string) {
      return runDetached(buildOpenCommand(platform, filePath))
    },
    revealInFolder(filePath: string) {
      return runDetached(buildRevealCommand(platform, filePath))
    }
  }
}
