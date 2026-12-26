# Local Open (`local-open`) v1.0.0

在笔记本的 Orca 里**零弹窗、无缓存副本**直接用本机软件（Word / WPS / Excel / PowerPoint / PDF 阅读器）打开远程主机原文件，基于 **Tailscale + SMB 3 加密 UNC 路径**。

## 为什么改用此方案

- **零 Orca 弹窗**：不再注册 `customEditors`，不会弹出关不掉的 Orca 原生文件页或系统通知弹窗。
- **原文件名 + 无大小限制 + 直接保存**：在 Word 里按一次 `Ctrl+S` 直接写回远程主机原路径，不需要切回 Orca 再按保存。
- **任意位置散落文件都能打开**：按前缀映射主机盘符或根目录（如 `D:\`、`E:\`、`C:\Users\<user>\Desktop`），复制主机路径后按 **`Alt+Shift+O`**（或点状态栏 **Host Open**）即可直接打开。
- **防误执行与防越权**：硬编码禁止打开 `.exe`/`.bat`/`.ps1`/`.msi`/`.lnk` 等可执行/脚本文件，拒绝 `..` 路径穿越，且不保存任何账号密码（凭据完全由系统凭据管理器托管）。

---

## 审核与部署步骤

### 第一步：在远程主机加固并开启 Tailscale 专属 SMB 共享

先审核 [scripts/setup-host-smb.ps1](./scripts/setup-host-smb.ps1)，确认无误后在**远程主机**的管理员 PowerShell 中运行（可先加 `-WhatIf` 预演）：

```powershell
.\scripts\setup-host-smb.ps1 `
  -ClientTailscaleIp "<笔记本Tailscale_IP>" `
  -ShareUser "orca-smb" `
  -Shares @{ DataD = "D:\"; DataE = "E:\" }
```

该脚本会完成 4 项加固：
1. 创建专用**非管理员**本地账号（交互式安全输入密码，不落盘明文）；
2. 禁用 SMBv1，强制开启 SMB 3 传输加密（`-EncryptData $true -RejectUnencryptedAccess $true`）；
3. 拒绝共享 `C:\` 和 `C:\Windows`，仅共享你显式指定的目录并授予最小权限；
4. 关闭宽泛的局域网文件共享入站规则，新增一条**仅放行笔记本单个 Tailscale IP 访问 TCP 445** 的防火墙规则。

如需随时撤销，执行 [scripts/teardown-host-smb.ps1](./scripts/teardown-host-smb.ps1)。

### 第二步：在笔记本保存一次系统 SMB 凭据（不挂载常驻盘符）

在**笔记本**的终端运行一次（不映射到 `Z:` 盘，减少勒索软件遍历盘符的风险）：

```powershell
cmdkey /add:<主机Tailscale_IP> /user:<主机名>\orca-smb /pass
```

验证连通性（仅需测一次）：

```powershell
Test-Path "\\<主机Tailscale_IP>\DataD"
```

### 第三步：在笔记本安装插件并填写两项配置

在笔记本的 Orca 中安装并启用本插件，然后在 **Settings → Plugins → Local Open** 中填写：
- **Remote host Tailscale IP or hostname**：填主机的 Tailscale IP（如 `100.x.y.z`）
- **Host path to SMB share mappings**：每行一条 `主机路径前缀=共享名`，例如：
  ```text
  D:\=DataD
  E:\=DataE
  ```
  （macOS 若已挂载到本地目录，可写成 `D:\=/Volumes/DataD`。）

---

## 日常使用

1. 在 Orca 对话、终端或文件树中复制远程主机的文件路径（支持 `D:\a\报告.docx`、`file:///D:/a/报告.docx`、带引号、Markdown 链接或带行号后缀）。
2. 按快捷键 **`Alt+Shift+O`**（或点击右下角状态栏 **`Host Open`**）。
3. 本机默认软件直接打开主机原件；状态栏短暂提示 `Opened: 报告.docx`，无任何弹窗。
4. 命令面板另提供 `Local Open: Reveal Host File in Folder`，可直接打开该文件所在的远程目录。

## 开发与验证

```bash
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
```
