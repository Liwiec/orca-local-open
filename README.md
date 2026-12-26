# Local Open (`local-open`)

A minimal Orca plugin for opening remote or local Office and document files (`.docx`, `.xlsx`, `.pptx`, `.pdf`, `.wps`, etc.) directly in your laptop's default desktop app (Word, WPS, Excel, PowerPoint) over Orca's native channel — zero SSH/SFTP/SMB setup, zero desktop toast popups.

## How It Works

1. Click a matching file in Orca's file explorer (local, SSH, or Paired Remote Orca Server, up to 64 MiB).
2. The editor streams 42 KiB chunks (within Orca's 64 KiB frame input lane, with automatic rate-limit retry for larger files) to the local worker running on your desktop machine.
3. The worker writes an isolated temp copy, opens your OS default app (`explorer.exe` / `open` / `xdg-open`), and watches for Office atomic saves.
4. When you save in Word / WPS / Excel, edits sync into Orca's buffer quietly; press `Ctrl+S` (`Cmd+S` on macOS) in the Orca tab to write back to the remote host with conflict protection.
5. On read-only tabs (such as chat file links), local edits are preserved on close and can be exported with one click via **Save Copy**.

## Settings

- **Auto-open in default desktop app** (`autoOpenOnTab`, default `true`)

## Development & Verification

```bash
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
```
