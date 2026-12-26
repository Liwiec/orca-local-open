import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { base64ToUint8, concatBytes, formatFileSize, splitBytes, uint8ToBase64 } from './editor/bytes'
import { buildOpenCommand, buildRevealCommand, type OsLauncher } from './os-launcher'
import { UPLOAD_CHUNK_SIZE_BYTES, type LocalChangedPayload } from './protocol'
import { isIgnoredWatchFilename, sanitizeFileType, SessionManager, sha256Hex } from './session-manager'
import * as workerModule from './worker'

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function makeFakeLauncher(): OsLauncher & { opened: string[]; revealed: string[] } {
  const opened: string[] = []
  const revealed: string[] = []
  return {
    opened,
    revealed,
    async openFile(filePath: string) {
      opened.push(filePath)
      return { ok: true, error: null }
    },
    async revealInFolder(filePath: string) {
      revealed.push(filePath)
      return { ok: true, error: null }
    }
  }
}

describe('os-launcher commands', () => {
  test('builds platform-specific open and reveal commands', () => {
    assert.deepEqual(buildOpenCommand('win32', 'C:\\tmp\\document.docx'), {
      command: 'explorer.exe',
      args: ['C:\\tmp\\document.docx']
    })
    assert.deepEqual(buildRevealCommand('win32', 'C:\\tmp\\document.docx'), {
      command: 'explorer.exe',
      args: ['/select,C:\\tmp\\document.docx']
    })
    assert.deepEqual(buildOpenCommand('darwin', '/tmp/document.docx'), {
      command: 'open',
      args: ['/tmp/document.docx']
    })
    assert.deepEqual(buildRevealCommand('darwin', '/tmp/document.docx'), {
      command: 'open',
      args: ['-R', '/tmp/document.docx']
    })
    assert.deepEqual(buildOpenCommand('linux', '/tmp/document.docx'), {
      command: 'xdg-open',
      args: ['/tmp/document.docx']
    })
    assert.deepEqual(buildRevealCommand('linux', '/tmp/document.docx'), {
      command: 'xdg-open',
      args: ['/tmp']
    })
  })
})

describe('bytes chunking and encoding', () => {
  test('round-trips multi-chunk binary buffers > 64 KiB without stack overflow', () => {
    const raw = new Uint8Array(150_000)
    for (let i = 0; i < raw.length; i += 1) {
      raw[i] = (i * 31) & 0xff
    }
    const chunks = splitBytes(raw, 40_000)
    assert.equal(chunks.length, 4)
    const decoded = chunks.map((c) => base64ToUint8(uint8ToBase64(c)))
    const reassembled = new Uint8Array(concatBytes(decoded))
    assert.equal(reassembled.byteLength, raw.byteLength)
    assert.equal(sha256Hex(reassembled), sha256Hex(raw))
  })

  test('formats file sizes cleanly', () => {
    assert.equal(formatFileSize(512), '512 B')
    assert.equal(formatFileSize(2048), '2.0 KB')
    assert.equal(formatFileSize(2.5 * 1024 * 1024), '2.50 MB')
  })
})

describe('SessionManager', () => {
  test('sanitizes file types and filters Office lock/temp filenames', () => {
    assert.equal(sanitizeFileType('.DOCX'), 'docx')
    assert.equal(sanitizeFileType('../evil.exe'), 'bin')
    assert.equal(sanitizeFileType('xlsx'), 'xlsx')

    assert.equal(isIgnoredWatchFilename('~$document.docx'), true)
    assert.equal(isIgnoredWatchFilename('~WRL0001.tmp'), true)
    assert.equal(isIgnoredWatchFilename('.~lock.document.docx#'), true)
    assert.equal(isIgnoredWatchFilename('document.remote.docx'), true)
    assert.equal(isIgnoredWatchFilename('document.docx'), false)
  })

  test('uploads chunks, opens externally, detects Office atomic rename save, and cleans up', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'orca-local-open-test-'))
    const launcher = makeFakeLauncher()
    const changes: Array<{ panelId: string; payload: LocalChangedPayload }> = []
    const errors: string[] = []

    const mgr = new SessionManager({
      baseDir,
      launcher,
      getDebounceMs: () => 200,
      onLocalChanged: (panelId, payload) => changes.push({ panelId, payload }),
      onLocalError: (_panelId, message) => errors.push(message),
      readRetryAttempts: 4,
      readRetryDelayMs: 50
    })

    try {
      const initial = Buffer.from('PK\x03\x04initial-docx-bytes')
      const { transferId } = mgr.beginTransfer('tab-1', {
        fileType: '.docx',
        totalBytes: initial.length,
        totalChunks: 1,
        docVersion: 1,
        readOnly: false,
        autoOpen: true,
        isRemoteUpdate: false
      })
      mgr.receiveChunk('tab-1', {
        transferId,
        index: 0,
        dataBase64: initial.toString('base64')
      })
      const committed = await mgr.commitTransfer('tab-1', transferId)

      assert.equal(committed.opened, true)
      assert.equal(committed.openError, null)
      assert.equal(launcher.opened.length, 1)
      assert.equal(launcher.opened[0], committed.localPath)
      assert.equal(readFileSync(committed.localPath).toString('utf8'), initial.toString('utf8'))

      // Wait past self-write watch suppression window.
      await sleep(1050)
      assert.equal(changes.length, 0)

      // Office temp lock file should be ignored.
      const lockFile = join(dirname(committed.localPath), '~$document.docx')
      writeFileSync(lockFile, Buffer.from('lock'))
      await sleep(350)
      assert.equal(changes.length, 0)

      // Simulate Word atomic save: write .tmp then rename over target.
      const updated = Buffer.from('PK\x03\x04edited-in-word-bytes-v2')
      const tmpSave = join(dirname(committed.localPath), '~WRL0001.tmp')
      writeFileSync(tmpSave, updated)
      renameSync(tmpSave, committed.localPath)

      for (let i = 0; i < 20 && changes.length === 0; i += 1) {
        await sleep(100)
      }
      assert.equal(changes.length, 1)
      assert.equal(changes[0].panelId, 'tab-1')
      assert.equal(changes[0].payload.sha256, sha256Hex(updated))

      // Pull edited bytes via readChunk and ack.
      const pulled = mgr.readChunk('tab-1', changes[0].payload.revision, 0)
      assert.equal(Buffer.from(pulled.dataBase64, 'base64').toString('utf8'), updated.toString('utf8'))
      mgr.ackSync('tab-1', changes[0].payload.revision, changes[0].payload.sha256)

      // Re-saving identical bytes should not emit another change.
      writeFileSync(committed.localPath, updated)
      await sleep(400)
      assert.equal(changes.length, 1)

      // Close session removes cached folder.
      mgr.closeSession('tab-1')
      assert.equal(existsSync(committed.localPath), false)
      assert.equal(errors.length, 0)
    } finally {
      mgr.cleanupAll()
      rmSync(baseDir, { recursive: true, force: true })
    }
  })

  test('detects local edits on read-only documents and preserves edited cache on close', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'orca-local-open-ro-'))
    const launcher = makeFakeLauncher()
    const changes: LocalChangedPayload[] = []

    const mgr = new SessionManager({
      baseDir,
      launcher,
      getDebounceMs: () => 200,
      onLocalChanged: (_panelId, payload) => changes.push(payload),
      onLocalError: () => {}
    })

    try {
      const payload = Buffer.from('%PDF-1.7 sample')
      const { transferId } = mgr.beginTransfer('tab-ro', {
        fileType: 'pdf',
        totalBytes: payload.length,
        totalChunks: 1,
        docVersion: 1,
        readOnly: true,
        autoOpen: false,
        isRemoteUpdate: false
      })
      mgr.receiveChunk('tab-ro', { transferId, index: 0, dataBase64: payload.toString('base64') })
      const res = await mgr.commitTransfer('tab-ro', transferId)
      assert.equal(res.opened, false)
      assert.equal(res.readOnly, true)

      await sleep(1050)
      const modified = Buffer.from('%PDF-1.7 modified-copy')
      writeFileSync(res.localPath, modified)

      for (let i = 0; i < 20 && changes.length === 0; i += 1) {
        await sleep(100)
      }
      assert.equal(changes.length, 1)
      assert.equal(changes[0].readOnly, true)

      // Snapshot returns the edited bytes cleanly.
      const snap = await mgr.prepareSnapshot('tab-ro')
      assert.equal(snap.sizeBytes, modified.length)
      const chunk = mgr.readChunk('tab-ro', snap.revision, 0)
      assert.equal(Buffer.from(chunk.dataBase64, 'base64').toString('utf8'), modified.toString('utf8'))

      // Closing a read-only tab that has local edits preserves the file on disk.
      mgr.closeSession('tab-ro')
      assert.equal(existsSync(res.localPath), true)
    } finally {
      mgr.cleanupAll()
      rmSync(baseDir, { recursive: true, force: true })
    }
  })

  test('deletes untouched read-only cache on close', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'orca-local-open-ro-clean-'))
    const launcher = makeFakeLauncher()
    const mgr = new SessionManager({
      baseDir,
      launcher,
      getDebounceMs: () => 200,
      onLocalChanged: () => {},
      onLocalError: () => {}
    })

    try {
      const payload = Buffer.from('%PDF-1.7 untouched')
      const { transferId } = mgr.beginTransfer('tab-ro-clean', {
        fileType: 'pdf',
        totalBytes: payload.length,
        totalChunks: 1,
        docVersion: 1,
        readOnly: true,
        autoOpen: false,
        isRemoteUpdate: false
      })
      mgr.receiveChunk('tab-ro-clean', { transferId, index: 0, dataBase64: payload.toString('base64') })
      const res = await mgr.commitTransfer('tab-ro-clean', transferId)
      assert.equal(existsSync(res.localPath), true)

      mgr.closeSession('tab-ro-clean')
      assert.equal(existsSync(res.localPath), false)
    } finally {
      mgr.cleanupAll()
      rmSync(baseDir, { recursive: true, force: true })
    }
  })
})

describe('worker integration via orca/testing', () => {
  test('handles small (50 KB), medium (2 MB), and large (8 MB) multi-chunk transfers with SHA-256 integrity', async () => {
    const host = mockHost({
      settings: { autoOpenOnTab: false }
    })
    const worker = await mountWorker(workerModule, { host })
    try {
      const tiers = [
        { label: 'small-50kb', size: 50 * 1024 },
        { label: 'medium-2mb', size: 2 * 1024 * 1024 },
        { label: 'large-8mb', size: 8 * 1024 * 1024 }
      ]
      for (const tier of tiers) {
        const data = Buffer.allocUnsafe(tier.size)
        for (let i = 0; i < data.length; i += 1) data[i] = (i * 17 + tier.size) & 0xff
        const chunks = splitBytes(data, UPLOAD_CHUNK_SIZE_BYTES)
        const begin = await worker.request('session.begin', {
          fileType: 'docx',
          totalBytes: data.length,
          totalChunks: chunks.length,
          docVersion: 1,
          readOnly: false,
          autoOpen: false,
          isRemoteUpdate: false
        })
        assert.ok(begin.transferId, tier.label)

        for (let i = 0; i < chunks.length; i += 1) {
          const b64 = uint8ToBase64(chunks[i])
          assert.ok(b64.length < 60 * 1024, `${tier.label} chunk ${i} must fit 64 KiB lane`)
          const chunkRes = await worker.request('session.chunk', {
            transferId: begin.transferId,
            index: i,
            dataBase64: b64
          })
          assert.equal(chunkRes.received, i + 1)
        }

        const commit = await worker.request('session.commit', { transferId: begin.transferId })
        assert.equal(commit.sizeBytes, data.length)
        assert.equal(commit.sha256, sha256Hex(data))
        assert.equal(existsSync(commit.localPath), true)
        const onDisk = readFileSync(commit.localPath)
        assert.equal(onDisk.length, data.length)
        assert.equal(sha256Hex(onDisk), sha256Hex(data))

        await worker.request('session.close', {})
        assert.equal(existsSync(commit.localPath), false)
      }
      assert.equal(worker.refusals.length, 0)
    } finally {
      await worker.deactivate()
    }
  })
})
