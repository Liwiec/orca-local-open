export interface PathMapping {
  /** Normalized forward-slash lowercase prefix without trailing slash (except drive root like `d:`). */
  readonly rawPrefix: string
  readonly normalizedPrefix: string
  /** SMB share name (e.g. `DataD`) or an already-mounted local base path (e.g. `/Volumes/DataD`). */
  readonly target: string
}

export interface ResolveInput {
  clipboardText: string
  hostAddress: string
  pathMappingsRaw: string
  allowedExtensionsRaw: string
  platform?: string
}

export type ResolveResult =
  | {
      ok: true
      targetPath: string
      fileName: string
      extension: string
      matchedPrefix: string
    }
  | {
      ok: false
      code:
        | 'empty_clipboard'
        | 'invalid_host'
        | 'no_mappings'
        | 'unmapped_path'
        | 'path_traversal'
        | 'blocked_extension'
        | 'disallowed_extension'
      message: string
    }

/**
 * Hardcoded executable/script extensions that are NEVER opened directly, regardless of user settings.
 */
export const BLOCKED_EXTENSIONS: ReadonlySet<string> = new Set([
  '.exe',
  '.msi',
  '.msp',
  '.bat',
  '.cmd',
  '.com',
  '.scr',
  '.pif',
  '.ps1',
  '.psm1',
  '.psd1',
  '.vbs',
  '.vbe',
  '.js',
  '.jse',
  '.wsf',
  '.wsh',
  '.hta',
  '.lnk',
  '.url',
  '.reg',
  '.msc',
  '.cpl',
  '.jar',
  '.dll',
  '.sys',
  '.inf',
  '.sh',
  '.bash',
  '.zsh',
  '.command',
  '.app',
  '.dmg',
  '.pkg'
])

const VALID_HOST_RE = /^[a-zA-Z0-9.-]{1,128}$/
const VALID_SHARE_RE = /^[a-zA-Z0-9._$ -]{1,80}$/

export function validateHostAddress(raw: string): string | null {
  const trimmed = raw.trim().replace(/^\\+/, '').replace(/^\/+/, '')
  if (!trimmed || !VALID_HOST_RE.test(trimmed)) return null
  if (trimmed.startsWith('.') || trimmed.endsWith('.') || trimmed.includes('..')) return null
  return trimmed
}

/**
 * Extracts a single file path from clipboard text, handling raw paths, quoted paths,
 * `file:///` URIs, Markdown links `[name](file:///...)`, and trailing `:line[:col]` suffixes.
 */
export function extractCandidatePath(clipboardText: string): string | null {
  let text = clipboardText.trim()
  if (!text) return null

  // If clipboard has multiple lines, take the first non-empty line only if it looks like a single path.
  const firstLine = text.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim() ?? ''
  if (!firstLine) return null
  text = firstLine

  // Extract URL from Markdown link: [label](file:///...) or [label](D:/...)
  const mdMatch = /^\[[^\]]*\]\(([^)]+)\)$/.exec(text)
  if (mdMatch) {
    text = mdMatch[1].trim()
  }

  // Strip surrounding quotes or backticks.
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'")) ||
    (text.startsWith('`') && text.endsWith('`'))
  ) {
    text = text.slice(1, -1).trim()
  }

  // Handle file:/// URIs (e.g. file:///D:/Orca/report.docx#L10)
  if (/^file:\/\//i.test(text)) {
    text = text.replace(/^file:\/\//i, '')
    // Strip hash/query anchors
    text = text.replace(/[?#].*$/, '')
    try {
      text = decodeURIComponent(text)
    } catch {
      // Keep raw string if malformed percent-encoding
    }
    // Windows file:///D:/... leaves a leading slash before drive letter
    if (/^\/[a-zA-Z]:[\\/]/.test(text)) {
      text = text.slice(1)
    }
  }

  // Strip trailing :line or :line:col (e.g. D:\docs\a.docx:12:4) while preserving drive colon D:
  text = text.replace(/(?<=.{2}):\d+(?::\d+)?$/, '')

  if (!text || /[\x00-\x1f]/.test(text)) return null
  return text
}

function normalizeHostPath(rawPath: string): { normalized: string; segments: string[] } | null {
  const unified = rawPath.replace(/\\/g, '/').replace(/\/+/g, '/')
  const isDrive = /^[a-zA-Z]:(?:\/|$)/.test(unified)
  const isPosixAbs = unified.startsWith('/')
  if (!isDrive && !isPosixAbs) return null

  const trimmed = unified.endsWith('/') && unified.length > 3 ? unified.slice(0, -1) : unified
  const rawSegments = trimmed.split('/').filter((s, idx) => s.length > 0 || (idx === 0 && isPosixAbs))

  // Resolve `.` and reject any `..` segment to prevent path traversal out of mapped roots.
  const cleanSegments: string[] = []
  for (const seg of rawSegments) {
    if (seg === '.') continue
    if (seg === '..') return null
    cleanSegments.push(seg)
  }

  if (isDrive) {
    const drive = cleanSegments[0]?.toLowerCase() ?? ''
    const rest = cleanSegments.slice(1)
    const normalized = rest.length > 0 ? `${drive}/${rest.join('/')}` : drive
    return { normalized, segments: [drive, ...rest] }
  }

  const rest = cleanSegments.filter(Boolean)
  return { normalized: `/${rest.join('/')}`, segments: rest }
}

export function parsePathMappings(raw: string): PathMapping[] {
  const result: PathMapping[] = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx <= 0) continue
    const rawPrefix = trimmed.slice(0, eqIdx).trim()
    const target = trimmed.slice(eqIdx + 1).trim()
    if (!rawPrefix || !target) continue

    const parsed = normalizeHostPath(rawPrefix)
    if (!parsed) continue
    result.push({
      rawPrefix,
      normalizedPrefix: parsed.normalized.toLowerCase(),
      target
    })
  }

  // Longest prefix matches first so sub-folder shares override whole-drive shares.
  result.sort((a, b) => b.normalizedPrefix.length - a.normalizedPrefix.length)
  return result
}

export function parseAllowedExtensions(raw: string): ReadonlySet<string> {
  const set = new Set<string>()
  for (const part of raw.split(/[\s,;]+/)) {
    const cleaned = part.trim().toLowerCase()
    if (!cleaned) continue
    set.add(cleaned.startsWith('.') ? cleaned : `.${cleaned}`)
  }
  return set
}

function getExtension(fileName: string): string {
  const dot = fileName.lastIndexOf('.')
  if (dot <= 0 || dot === fileName.length - 1) return ''
  return fileName.slice(dot).toLowerCase()
}

function isLocalMountTarget(target: string): boolean {
  return target.startsWith('/') || target.startsWith('\\\\') || /^[a-zA-Z]:[\\/]/.test(target)
}

export function resolveTargetPath(input: ResolveInput): ResolveResult {
  const candidate = extractCandidatePath(input.clipboardText)
  if (!candidate) {
    return {
      ok: false,
      code: 'empty_clipboard',
      message: 'Clipboard does not contain a valid file path.'
    }
  }

  const normalizedCandidate = normalizeHostPath(candidate)
  if (!normalizedCandidate) {
    return {
      ok: false,
      code: candidate.includes('..') ? 'path_traversal' : 'unmapped_path',
      message: candidate.includes('..')
        ? 'Path containing ".." is blocked for safety.'
        : 'Clipboard text is not an absolute host file path.'
    }
  }

  const fileName = normalizedCandidate.segments[normalizedCandidate.segments.length - 1] ?? ''
  if (!fileName || /^[a-zA-Z]:$/.test(fileName)) {
    return {
      ok: false,
      code: 'unmapped_path',
      message: 'Clipboard points to a drive root rather than a file.'
    }
  }

  const extension = getExtension(fileName)
  if (extension && BLOCKED_EXTENSIONS.has(extension)) {
    return {
      ok: false,
      code: 'blocked_extension',
      message: `Blocked executable file type (${extension}).`
    }
  }

  const allowSet = parseAllowedExtensions(input.allowedExtensionsRaw)
  if (allowSet.size > 0 && (!extension || !allowSet.has(extension))) {
    return {
      ok: false,
      code: 'disallowed_extension',
      message: `Extension "${extension || '(none)'}" is not in allowedExtensions.`
    }
  }

  const mappings = parsePathMappings(input.pathMappingsRaw)
  if (mappings.length === 0) {
    return {
      ok: false,
      code: 'no_mappings',
      message: 'No pathMappings configured in Local Open settings.'
    }
  }

  const candidateLower = normalizedCandidate.normalized.toLowerCase()
  const matched = mappings.find(
    (m) =>
      candidateLower === m.normalizedPrefix || candidateLower.startsWith(`${m.normalizedPrefix}/`)
  )
  if (!matched) {
    return {
      ok: false,
      code: 'unmapped_path',
      message: `Path does not match any configured SMB share mapping.`
    }
  }

  const relPart = normalizedCandidate.normalized.slice(matched.normalizedPrefix.length).replace(/^\/+/, '')
  if (!relPart) {
    return {
      ok: false,
      code: 'unmapped_path',
      message: 'Clipboard points to a mapped root folder, not a file inside it.'
    }
  }

  const platform = input.platform ?? process.platform

  if (isLocalMountTarget(matched.target)) {
    if (platform === 'win32' || matched.target.startsWith('\\\\') || /^[a-zA-Z]:[\\/]/.test(matched.target)) {
      const base = matched.target.replace(/[\\/]+$/, '')
      const relWin = relPart.replace(/\//g, '\\')
      return {
        ok: true,
        targetPath: `${base}\\${relWin}`,
        fileName,
        extension,
        matchedPrefix: matched.rawPrefix
      }
    }
    const base = matched.target.replace(/\/+$/, '')
    return {
      ok: true,
      targetPath: `${base}/${relPart}`,
      fileName,
      extension,
      matchedPrefix: matched.rawPrefix
    }
  }

  const host = validateHostAddress(input.hostAddress)
  if (!host) {
    return {
      ok: false,
      code: 'invalid_host',
      message: 'Configure hostAddress (Tailscale IP) in Local Open settings first.'
    }
  }

  if (!VALID_SHARE_RE.test(matched.target) || matched.target.includes('..')) {
    return {
      ok: false,
      code: 'no_mappings',
      message: `Invalid SMB share name "${matched.target}".`
    }
  }

  if (platform === 'win32') {
    const relWin = relPart.replace(/\//g, '\\')
    return {
      ok: true,
      targetPath: `\\\\${host}\\${matched.target}\\${relWin}`,
      fileName,
      extension,
      matchedPrefix: matched.rawPrefix
    }
  }

  // On macOS/Linux without an explicit local mount path, pass standard smb:// URL.
  const encodedRel = relPart
    .split('/')
    .map((s) => encodeURIComponent(s))
    .join('/')
  return {
    ok: true,
    targetPath: `smb://${host}/${encodeURIComponent(matched.target)}/${encodedRel}`,
    fileName,
    extension,
    matchedPrefix: matched.rawPrefix
  }
}
