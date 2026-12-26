import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { buildOpenCommand, buildRevealCommand, type OsLauncher } from './os-launcher'
import {
  BLOCKED_EXTENSIONS,
  extractCandidatePath,
  parsePathMappings,
  resolveTargetPath,
  validateHostAddress
} from './path-mapper'
import { createWorkerActivate, deactivate } from './worker'

describe('extractCandidatePath', () => {
  test('extracts raw, quoted, forward-slash, file:// URI, Markdown link, and line-suffixed paths', () => {
    assert.equal(extractCandidatePath('D:\\Orca\\report.docx'), 'D:\\Orca\\report.docx')
    assert.equal(extractCandidatePath('"D:\\My Docs\\表 1.xlsx"'), 'D:\\My Docs\\表 1.xlsx')
    assert.equal(
      extractCandidatePath('file:///D:/My%20Docs/%E6%8A%A5%E5%91%8A.docx#L12'),
      'D:/My Docs/报告.docx'
    )
    assert.equal(
      extractCandidatePath('[report.docx](file:///D:/Work/report.docx)'),
      'D:/Work/report.docx'
    )
    assert.equal(extractCandidatePath('E:\\data\\result.csv:42:5'), 'E:\\data\\result.csv')
    assert.equal(extractCandidatePath('   '), null)
  })
})

describe('resolveTargetPath', () => {
  const baseInput = {
    hostAddress: '100.64.0.10',
    pathMappingsRaw: 'D:\\=DataD\nD:\\Orca\\Outputs=OrcaOut\nE:\\=DataE',
    allowedExtensionsRaw: '.docx,.xlsx,.pdf,.csv',
    platform: 'win32'
  }

  test('maps Windows paths to UNC paths using longest-prefix priority', () => {
    const res1 = resolveTargetPath({
      ...baseInput,
      clipboardText: 'D:\\Projects\\paper\\draft.docx'
    })
    assert.equal(res1.ok, true)
    if (res1.ok) {
      assert.equal(res1.targetPath, '\\\\100.64.0.10\\DataD\\Projects\\paper\\draft.docx')
      assert.equal(res1.fileName, 'draft.docx')
    }

    const res2 = resolveTargetPath({
      ...baseInput,
      clipboardText: 'D:/Orca/Outputs/table1.xlsx'
    })
    assert.equal(res2.ok, true)
    if (res2.ok) {
      assert.equal(res2.targetPath, '\\\\100.64.0.10\\OrcaOut\\table1.xlsx')
    }
  })

  test('supports macOS local mount paths and smb:// fallback', () => {
    const mounted = resolveTargetPath({
      clipboardText: 'D:\\Work\\deck.pdf',
      hostAddress: '100.64.0.10',
      pathMappingsRaw: 'D:\\=/Volumes/DataD',
      allowedExtensionsRaw: '.pdf',
      platform: 'darwin'
    })
    assert.equal(mounted.ok, true)
    if (mounted.ok) {
      assert.equal(mounted.targetPath, '/Volumes/DataD/Work/deck.pdf')
    }

    const smbUrl = resolveTargetPath({
      clipboardText: 'D:\\My Folder\\deck.pdf',
      hostAddress: '100.64.0.10',
      pathMappingsRaw: 'D:\\=DataD',
      allowedExtensionsRaw: '.pdf',
      platform: 'darwin'
    })
    assert.equal(smbUrl.ok, true)
    if (smbUrl.ok) {
      assert.equal(smbUrl.targetPath, 'smb://100.64.0.10/DataD/My%20Folder/deck.pdf')
    }
  })

  test('unconditionally blocks executable extensions even if added to allowedExtensions', () => {
    for (const ext of ['.exe', '.bat', '.ps1', '.cmd', '.msi', '.lnk']) {
      assert.equal(BLOCKED_EXTENSIONS.has(ext), true)
      const res = resolveTargetPath({
        ...baseInput,
        allowedExtensionsRaw: '.docx,.exe,.bat,.ps1,.cmd,.msi,.lnk',
        clipboardText: `D:\\tools\\run${ext}`
      })
      assert.equal(res.ok, false)
      if (!res.ok) {
        assert.equal(res.code, 'blocked_extension')
      }
    }
  })

  test('rejects path traversal, disallowed extensions, unmapped drives, and invalid hosts', () => {
    const trav = resolveTargetPath({
      ...baseInput,
      clipboardText: 'D:\\Projects\\..\\..\\Windows\\win.pdf'
    })
    assert.equal(trav.ok, false)
    if (!trav.ok) assert.equal(trav.code, 'path_traversal')

    const extErr = resolveTargetPath({
      ...baseInput,
      clipboardText: 'D:\\Projects\\archive.zip'
    })
    assert.equal(extErr.ok, false)
    if (!extErr.ok) assert.equal(extErr.code, 'disallowed_extension')

    const unmapped = resolveTargetPath({
      ...baseInput,
      clipboardText: 'C:\\Windows\\report.pdf'
    })
    assert.equal(unmapped.ok, false)
    if (!unmapped.ok) assert.equal(unmapped.code, 'unmapped_path')

    const badHost = resolveTargetPath({
      ...baseInput,
      hostAddress: '100.64.0.10\\evil',
      clipboardText: 'D:\\Projects\\report.docx'
    })
    assert.equal(badHost.ok, false)
    if (!badHost.ok) assert.equal(badHost.code, 'invalid_host')
    assert.equal(validateHostAddress('100.64.0.10'), '100.64.0.10')
    assert.equal(validateHostAddress(''), null)
  })

  test('sorts mappings by longest prefix and ignores comments', () => {
    const mappings = parsePathMappings('# comment\nD:\\=DataD\nD:\\Orca\\Docs=Docs\n')
    assert.equal(mappings.length, 2)
    assert.equal(mappings[0].target, 'Docs')
    assert.equal(mappings[1].target, 'DataD')
  })
})

describe('os-launcher commands', () => {
  test('builds platform-specific open and reveal commands for UNC paths', () => {
    const unc = '\\\\100.64.0.10\\DataD\\report.docx'
    assert.deepEqual(buildOpenCommand('win32', unc), { command: 'explorer.exe', args: [unc] })
    assert.deepEqual(buildRevealCommand('win32', unc), {
      command: 'explorer.exe',
      args: [`/select,${unc}`]
    })
    assert.deepEqual(buildOpenCommand('darwin', '/Volumes/DataD/a.docx'), {
      command: 'open',
      args: ['/Volumes/DataD/a.docx']
    })
    assert.deepEqual(buildRevealCommand('darwin', '/Volumes/DataD/a.docx'), {
      command: 'open',
      args: ['-R', '/Volumes/DataD/a.docx']
    })
  })
})

describe('worker command integration via orca/testing', () => {
  test('opens and reveals mapped host file from clipboard with zero popups and updates status bar', async () => {
    const opened: string[] = []
    const revealed: string[] = []
    const launcher: OsLauncher = {
      async openFile(p) {
        opened.push(p)
        return { ok: true, error: null }
      },
      async revealInFolder(p) {
        revealed.push(p)
        return { ok: true, error: null }
      }
    }

    const host = mockHost({
      settings: {
        hostAddress: '100.64.0.10',
        pathMappings: 'D:\\=DataD',
        allowedExtensions: '.docx,.xlsx'
      }
    })

    const worker = await mountWorker(
      {
        default: createWorkerActivate({
          platform: 'win32',
          clipboard: {
            async readText() {
              return 'file:///D:/Reports/%E6%B5%8B%E8%AF%95.docx'
            }
          },
          launcher,
          checkExists: () => ({ exists: true, isFile: true })
        }),
        deactivate
      },
      { host }
    )

    try {
      const openMsg = await worker.command('localOpen.openFromClipboard')
      assert.equal(opened.length, 1)
      assert.equal(opened[0], '\\\\100.64.0.10\\DataD\\Reports\\测试.docx')
      assert.match(String(openMsg), /Opened: 测试\.docx/)

      const revealMsg = await worker.command('localOpen.revealFromClipboard')
      assert.equal(revealed.length, 1)
      assert.equal(revealed[0], '\\\\100.64.0.10\\DataD\\Reports\\测试.docx')
      assert.match(String(revealMsg), /Revealed: 测试\.docx/)

      const statusCalls = host.callsOf('statusBar.update')
      assert.ok(statusCalls.length >= 2)
      assert.equal(worker.refusals.length, 0)
    } finally {
      await worker.deactivate()
    }
  })
})
