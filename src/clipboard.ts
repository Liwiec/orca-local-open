import { execFile } from 'node:child_process'

export interface ClipboardReader {
  readText(): Promise<string>
}

function runRead(command: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 3000, maxBuffer: 256 * 1024, windowsHide: true }, (err, stdout) => {
      if (err) {
        reject(err)
        return
      }
      resolve(stdout)
    })
  })
}

export function createClipboardReader(platform: string = process.platform): ClipboardReader {
  return {
    async readText(): Promise<string> {
      if (platform === 'win32') {
        return runRead('powershell.exe', [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $t = Get-Clipboard -Raw; if ($null -ne $t) { [Console]::Out.Write($t) }'
        ])
      }
      if (platform === 'darwin') {
        return runRead('pbpaste', [])
      }
      try {
        return await runRead('wl-paste', ['--no-newline'])
      } catch {
        return runRead('xclip', ['-o', '-selection', 'clipboard'])
      }
    }
  }
}
