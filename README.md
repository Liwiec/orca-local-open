# Local Open (`local-open`)

A lightweight Orca plugin for opening remote or local Office and document files (`.docx`, `.xlsx`, `.pptx`, `.pdf`, `.wps`, etc.) directly in your laptop's default desktop app (Microsoft Word, WPS Office, Excel, PowerPoint) over Orca's native channel — with zero SSH/SFTP/SMB setup.

## How It Works

1. Click a matching file in Orca's file explorer (works on local workspaces, SSH targets, and Paired Remote Orca Servers up to 64 MiB).
2. Orca transfers the document bytes to this plugin's editor tab, which hands them to the local worker running on your desktop machine.
3. The local worker writes a clean per-tab temp copy, launches your OS default app (`explorer.exe` on Windows, `open` on macOS, `xdg-open` on Linux), and watches the temp folder for saves (handling Word/WPS atomic temp-file replacement and lock files).
4. When you save in Word / WPS / Excel, the worker pushes the updated bytes back into Orca's document buffer and notifies you. Press `Ctrl+S` (`Cmd+S` on macOS) in the Orca file tab to atomically write back to the remote host with Orca's built-in conflict check.

## Supported Extensions

`.docx`, `.doc`, `.docm`, `.xlsx`, `.xlsm`, `.xls`, `.xlsb`, `.pptx`, `.ppt`, `.pptm`, `.pdf`, `.rtf`, `.odt`, `.ods`, `.odp`, `.wps`, `.et`, `.dps`

## Settings

- **Auto-open in default desktop app** (`autoOpenOnTab`, default `true`): Launch the external app automatically when a matching tab opens.
- **Notify when local edits sync to Orca** (`notifyOnSync`, default `true`): Show a desktop notification when local edits are ready to save back to the remote host.
- **Local save debounce delay (ms)** (`watchDebounceMs`, default `500`): Wait window after local saves before reading back.

## Development & Verification

```bash
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
orca plugin dev load . --json
```

## Notes

- Orca binary custom editors do not autosave silently; pressing `Ctrl+S` / `Cmd+S` in Orca commits the synced edits to the remote host and triggers Orca's Reload/Overwrite prompt if the remote file changed concurrently.
- Orca does not expose original file paths to custom editors, so local temp copies are named `document.<ext>`. Saving back via Orca always writes to the original remote path and filename.
