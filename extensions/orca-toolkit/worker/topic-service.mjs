import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_VAULT_ROOT, expandHomePath, resolveMemfwBinaries } from './memory-service.mjs'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const TOPIC_ARCHIVER_SCRIPT = path.join(__dirname, 'topic-archiver.py')
export const DEFAULT_ARCHIVE_DIR = path.join(os.homedir(), 'Documents', 'Agent-Archive')
export const DEFAULT_TOPIC_STATE_PATH = path.join(os.homedir(), '.conductor', 'nondev-topics.json')

export const TOPIC_BUCKETS = [
  { id: 'study', name: '学习与课程', file: 'study.md' },
  { id: 'research', name: '研究与规划', file: 'research.md' },
  { id: 'personal', name: '个人事务与写作', file: 'personal.md' },
  { id: 'noise', name: '碎片与噪音', file: 'noise-log.md' }
]

export function readTopicLibrary({
  statePath = DEFAULT_TOPIC_STATE_PATH,
  archiveDir = DEFAULT_ARCHIVE_DIR
} = {}) {
  const resolvedState = expandHomePath(statePath)
  const resolvedArchive = expandHomePath(archiveDir)
  let raw = { version: 1, lastRunAt: null, entries: {}, bucketHashes: {} }
  if (fs.existsSync(resolvedState)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(resolvedState, 'utf8'))
      if (parsed && typeof parsed === 'object') raw = parsed
    } catch {
      // keep default empty state
    }
  }

  const entries = Object.values(raw.entries || {})
  const byBucket = Object.fromEntries(TOPIC_BUCKETS.map((b) => [b.id, []]))
  let devSkipped = 0
  for (const e of entries) {
    if (!e || typeof e !== 'object') continue
    if (e.kind === 'dev') {
      devSkipped += 1
    } else if (byBucket[e.kind]) {
      byBucket[e.kind].push(e)
    }
  }
  for (const b of TOPIC_BUCKETS) {
    byBucket[b.id].sort((a, c) => String(c.updatedAt || '').localeCompare(String(a.updatedAt || '')))
  }

  return {
    ok: true,
    lastRunAt: raw.lastRunAt || null,
    archiveDir: raw.archiveDir || resolvedArchive,
    indexFile: path.join(raw.archiveDir || resolvedArchive, 'INDEX.md'),
    totalScanned: entries.length,
    devSkipped,
    nonDevCount: byBucket.study.length + byBucket.research.length + byBucket.personal.length,
    buckets: TOPIC_BUCKETS.map((b) => ({
      ...b,
      count: byBucket[b.id].length,
      filePath: path.join(raw.archiveDir || resolvedArchive, b.file),
      sessions: byBucket[b.id]
    }))
  }
}

export async function runTopicArchiver({
  vaultRoot = DEFAULT_VAULT_ROOT,
  archiveDir = DEFAULT_ARCHIVE_DIR,
  statePath = DEFAULT_TOPIC_STATE_PATH,
  days = 30,
  limit = 120,
  writeMemfw = true,
  noLlm = false,
  fullRescan = false,
  moveSession = '',
  moveBucket = '',
  pythonBin = null
} = {}) {
  const py = pythonBin || resolveMemfwBinaries().memfwPython
  if (!py || !fs.existsSync(py)) {
    return { ok: false, error: '未找到 memfw Python 运行环境' }
  }
  const args = [
    TOPIC_ARCHIVER_SCRIPT,
    '--vault-root', expandHomePath(vaultRoot),
    '--archive-dir', expandHomePath(archiveDir),
    '--state-path', expandHomePath(statePath),
    '--days', String(days),
    '--limit', String(limit),
    '--json'
  ]
  if (writeMemfw) args.push('--write-memfw')
  if (noLlm) args.push('--no-llm')
  if (fullRescan) args.push('--full-rescan')
  if (moveSession && moveBucket) {
    args.push('--move-session', String(moveSession), '--move-bucket', String(moveBucket))
  }

  try {
    const { stdout, stderr } = await execFileAsync(py, args, {
      timeout: 180_000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, PYTHONUNBUFFERED: '1' }
    })
    const line = String(stdout || '').trim().split('\n').filter(Boolean).pop() || '{}'
    const parsed = JSON.parse(line)
    return {
      ...parsed,
      stderr: stderr ? String(stderr).slice(-400) : ''
    }
  } catch (err) {
    const rawOut = String(err?.stdout || '').trim()
    try {
      const parsed = JSON.parse(rawOut.split('\n').filter(Boolean).pop() || '{}')
      if (parsed && typeof parsed.ok === 'boolean') return parsed
    } catch {
      // fall through
    }
    return { ok: false, error: String(err?.stderr || err?.message || err).slice(0, 300) }
  }
}
