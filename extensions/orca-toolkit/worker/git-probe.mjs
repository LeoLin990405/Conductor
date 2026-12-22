import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { promisify } from 'node:util'
import { buildProjectKey, isRemoteHost } from './views-store.mjs'

const execFileAsync = promisify(execFile)

const DEFAULT_TTL_MS = 15_000
const DEFAULT_CONCURRENCY = 4
const DEFAULT_TIMEOUT_MS = 1500

export function parseGitPorcelainV1(stdout) {
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .filter((l) => l.length > 0)
  let branch = null
  let ahead = 0
  let behind = 0
  let dirtyCount = 0

  for (const line of lines) {
    if (line.startsWith('## ')) {
      const header = line.slice(3).trim()
      const aheadMatch = header.match(/ahead (\d+)/)
      const behindMatch = header.match(/behind (\d+)/)
      if (aheadMatch) ahead = Number(aheadMatch[1]) || 0
      if (behindMatch) behind = Number(behindMatch[1]) || 0
      const branchPart = header.split('...')[0].replace(/\s*\[.*\]$/, '').trim()
      if (branchPart.startsWith('No commits yet on ')) {
        branch = branchPart.slice('No commits yet on '.length).trim()
      } else if (branchPart && !branchPart.startsWith('HEAD (')) {
        branch = branchPart
      } else if (branchPart.startsWith('HEAD (')) {
        branch = 'HEAD'
      }
      continue
    }
    dirtyCount += 1
  }

  return {
    branch,
    ahead,
    behind,
    dirtyCount,
    clean: dirtyCount === 0
  }
}

export async function probeSingleGitRepo(repoPath, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!repoPath || !fs.existsSync(repoPath)) return null
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', repoPath, 'status', '--porcelain=v1', '-b', '--untracked-files=normal'],
      {
        timeout: timeoutMs,
        maxBuffer: 512 * 1024,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }
      }
    )
    return parseGitPorcelainV1(stdout)
  } catch {
    return null
  }
}

export function createGitProbeCache({ ttlMs = DEFAULT_TTL_MS, concurrency = DEFAULT_CONCURRENCY } = {}) {
  const cache = new Map()

  async function probeProjects(projects, { force = false } = {}) {
    const now = Date.now()
    const out = new Map()
    const toProbe = []

    for (const p of projects || []) {
      if (!p || p.kind !== 'git' || isRemoteHost(p.hostId) || !p.path) continue
      const key = buildProjectKey(p)
      const cached = cache.get(key)
      if (!force && cached && (now - cached.ts) < ttlMs) {
        if (cached.value) out.set(key, cached.value)
        continue
      }
      toProbe.push({ key, path: p.path })
    }

    if (toProbe.length === 0) return out

    let idx = 0
    const workerCount = Math.min(concurrency, toProbe.length)
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (idx < toProbe.length) {
          const item = toProbe[idx]
          idx += 1
          const value = await probeSingleGitRepo(item.path)
          cache.set(item.key, { ts: Date.now(), value })
          if (value) out.set(item.key, value)
        }
      })
    )

    return out
  }

  return {
    probeProjects,
    clear() {
      cache.clear()
    }
  }
}
