import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const DEFAULT_WORKTREES_DIR = path.join(os.homedir(), '.conductor', 'worktrees')
const repoMergeLocks = new Map()

function resolveRepoLockKey(repoPath) {
  if (!repoPath) return ''
  try {
    return fs.realpathSync(repoPath)
  } catch {
    return path.resolve(repoPath)
  }
}

function withRepoMergeLock(repoPath, fn) {
  const key = resolveRepoLockKey(repoPath)
  if (!key) return fn()
  const prev = repoMergeLocks.get(key) || Promise.resolve()
  const run = prev.catch(() => {}).then(() => fn())
  const tail = run.catch(() => {}).finally(() => {
    if (repoMergeLocks.get(key) === tail) repoMergeLocks.delete(key)
  })
  repoMergeLocks.set(key, tail)
  return run
}

function sanitizeToken(raw, maxLen = 32) {
  return String(raw || 'wt').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, maxLen) || 'wt'
}

function isWorkbenchNoise(relPath) {
  const clean = String(relPath || '').trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/')
  if (!clean) return true
  if (clean === '.orca' || clean.startsWith('.orca/') || clean.includes('/.orca/')) return true
  if (/\.(?:superagent|memhub)$/i.test(clean)) return true
  return false
}

export async function canIsolateParallelWorktree(repoPath) {
  if (!repoPath || !fs.existsSync(repoPath)) {
    return { ok: false, reason: 'repo_missing' }
  }
  try {
    const { stdout: topOut } = await execFileAsync('git', ['-C', repoPath, 'rev-parse', '--show-toplevel'], { timeout: 3000 })
    const topLevel = String(topOut || '').trim()
    if (!topLevel) return { ok: false, reason: 'not_git_repo' }
    const { stdout: headOut } = await execFileAsync('git', ['-C', repoPath, 'rev-parse', 'HEAD'], { timeout: 3000 })
    const headSha = String(headOut || '').trim()
    if (!headSha) return { ok: false, reason: 'no_head_commit' }

    const { stdout: statusOut } = await execFileAsync('git', ['-C', repoPath, 'status', '--porcelain'], { timeout: 3500 })
    const dirtyLines = String(statusOut || '')
      .split(/\r?\n/)
      .filter((l) => l.length >= 4 && !isWorkbenchNoise(l.slice(3).trim()))
    if (dirtyLines.length > 0) {
      return { ok: false, reason: 'dirty_working_tree', dirtyCount: dirtyLines.length }
    }
    return { ok: true, topLevel, headSha }
  } catch (err) {
    return { ok: false, reason: 'git_error', error: String(err?.message || err).slice(0, 160) }
  }
}

export async function createIsolatedWorktree({
  repoPath,
  threadId = 'thread',
  pillKey = 'step',
  baseDir = DEFAULT_WORKTREES_DIR
} = {}) {
  const safeTid = sanitizeToken(threadId, 28)
  const safeKey = sanitizeToken(pillKey, 24)
  const nonce = crypto.randomBytes(2).toString('hex')
  const branchName = `sa-par/${safeTid}/${safeKey}-${nonce}`
  const worktreePath = path.join(baseDir, safeTid, `${safeKey}-${nonce}`)

  fs.mkdirSync(path.dirname(worktreePath), { recursive: true, mode: 0o700 })
  await execFileAsync('git', ['-C', repoPath, 'worktree', 'add', '-b', branchName, worktreePath, 'HEAD'], {
    timeout: 15000
  })
  const { stdout: headOut } = await execFileAsync('git', ['-C', worktreePath, 'rev-parse', 'HEAD'], { timeout: 3000 })
  return {
    ok: true,
    repoPath,
    worktreePath,
    branchName,
    baseSha: String(headOut || '').trim()
  }
}

export async function cleanupIsolatedWorktree({ repoPath, worktreePath, branchName, keepBranch = false } = {}) {
  if (repoPath && worktreePath) {
    try {
      await execFileAsync('git', ['-C', repoPath, 'worktree', 'remove', '--force', worktreePath], { timeout: 10000 })
    } catch {
      try {
        fs.rmSync(worktreePath, { recursive: true, force: true })
        await execFileAsync('git', ['-C', repoPath, 'worktree', 'prune'], { timeout: 5000 })
      } catch {
        // best-effort
      }
    }
  }
  if (!keepBranch && repoPath && branchName) {
    try {
      await execFileAsync('git', ['-C', repoPath, 'branch', '-D', branchName], { timeout: 5000 })
    } catch {
      // ignore if already removed
    }
  }
}

export async function mergeAndCleanupIsolatedWorktree({
  repoPath,
  worktreePath,
  branchName,
  baseSha = null,
  commitMessage = 'chore(super-agent): parallel isolated worker changes'
} = {}) {
  try {
    // 1. If worker left uncommitted edits inside the isolated worktree, snapshot-commit them on the temp branch
    const { stdout: wtStatus } = await execFileAsync('git', ['-C', worktreePath, 'status', '--porcelain'], { timeout: 4000 })
    const dirtyFiles = String(wtStatus || '')
      .split(/\r?\n/)
      .filter((l) => l.length >= 4 && !isWorkbenchNoise(l.slice(3).trim()))
    if (dirtyFiles.length > 0) {
      await execFileAsync('git', ['-C', worktreePath, 'add', '-A'], { timeout: 5000 })
      // Unstage any workbench noise (.orca/, *.superagent, *.memhub) that co-exists with real edits
      try {
        const { stdout: stagedOut } = await execFileAsync(
          'git',
          ['-C', worktreePath, 'diff', '--cached', '--name-only', '-z'],
          { timeout: 4000 }
        )
        const noisePaths = String(stagedOut || '')
          .split('\0')
          .filter((p) => p && isWorkbenchNoise(p))
        if (noisePaths.length > 0) {
          await execFileAsync('git', ['-C', worktreePath, 'reset', '-q', 'HEAD', '--', ...noisePaths], { timeout: 5000 })
        }
      } catch {
        // best-effort unstage noise
      }
      const { stdout: remainingStaged } = await execFileAsync(
        'git',
        ['-C', worktreePath, 'diff', '--cached', '--name-only'],
        { timeout: 4000 }
      )
      if (String(remainingStaged || '').trim()) {
        await execFileAsync(
          'git',
          [
            '-C',
            worktreePath,
            '-c',
            'user.name=Conductor Super-Agent',
            '-c',
            'user.email=super-agent@local',
            'commit',
            '-m',
            commitMessage
          ],
          { timeout: 10000 }
        )
      }
    }

    // 2. Check whether the isolated branch actually has new commits vs baseSha
    const { stdout: branchHeadOut } = await execFileAsync('git', ['-C', worktreePath, 'rev-parse', 'HEAD'], { timeout: 3000 })
    const branchHead = String(branchHeadOut || '').trim()
    if (baseSha && branchHead === baseSha) {
      await withRepoMergeLock(repoPath, () =>
        cleanupIsolatedWorktree({ repoPath, worktreePath, branchName, keepBranch: false })
      )
      return { ok: true, merged: false, noChanges: true, changedFiles: [] }
    }

    // Collect changed files on the isolated branch before merging
    let changedFiles = []
    if (baseSha) {
      try {
        const { stdout: diffOut } = await execFileAsync(
          'git',
          ['-C', worktreePath, 'diff', '--name-status', `${baseSha}..${branchHead}`],
          { timeout: 4000 }
        )
        changedFiles = String(diffOut || '')
          .split(/\r?\n/)
          .map((l) => l.trim().split('\t'))
          .filter((p) => p.length >= 2 && !isWorkbenchNoise(p.at(-1)))
          .map((p) => ({ status: (p[0] || 'M').slice(0, 2).trim() || 'M', path: p.at(-1).trim() }))
      } catch {
        changedFiles = []
      }
    }

    // 3. Serialize merge + cleanup per repository so concurrent batches never race on .git/index.lock
    return await withRepoMergeLock(repoPath, async () => {
      try {
        await execFileAsync(
          'git',
          [
            '-C',
            repoPath,
            '-c',
            'user.name=Conductor Super-Agent',
            '-c',
            'user.email=super-agent@local',
            'merge',
            '--no-ff',
            '--no-edit',
            branchName
          ],
          { timeout: 15000 }
        )
      } catch (mergeErr) {
        let hasMergeHead = false
        try {
          await execFileAsync('git', ['-C', repoPath, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'], { timeout: 3000 })
          hasMergeHead = true
        } catch {
          hasMergeHead = false
        }
        if (hasMergeHead) {
          try {
            await execFileAsync('git', ['-C', repoPath, 'merge', '--abort'], { timeout: 5000 })
          } catch {
            // ignore
          }
        }
        // Keep the temp branch intact for inspection, and remove the clean worktree dir so mounts never leak
        await cleanupIsolatedWorktree({ repoPath, worktreePath, branchName, keepBranch: true })
        if (hasMergeHead) {
          return {
            ok: false,
            merged: false,
            conflict: true,
            branchName,
            worktreePath,
            changedFiles,
            error: `并行分支 ${branchName} 合并冲突，已自动中止合并并保留该分支供人工确认（主工作区未被污染）。`
          }
        }
        const detail = String(mergeErr?.stderr || mergeErr?.message || mergeErr).replace(/\s+/g, ' ').trim().slice(0, 200)
        return {
          ok: false,
          merged: false,
          conflict: false,
          branchName,
          worktreePath,
          changedFiles,
          error: `并行分支 ${branchName} 合并失败（已保留该分支，未污染主工作区）：${detail}`
        }
      }

      await cleanupIsolatedWorktree({ repoPath, worktreePath, branchName, keepBranch: false })
      return { ok: true, merged: true, noChanges: false, changedFiles }
    })
  } catch (err) {
    return {
      ok: false,
      merged: false,
      conflict: false,
      branchName,
      worktreePath,
      changedFiles: [],
      error: String(err?.message || err).slice(0, 240)
    }
  }
}

/**
 * Compute bounded L1 × L2 subagent fan-out hint (M × N <= 6).
 */
export function computeSubagentBudget({ parallelL1Count = 1, effort = 'medium', scopeSize = 'medium', isolated = false } = {}) {
  const eff = String(effort || 'medium').toLowerCase()
  const scope = String(scopeSize || 'medium').toLowerCase()
  if (eff === 'low' || scope === 'small') {
    return { maxSubagents: 0, note: '' }
  }
  const m = Math.max(1, Number(parallelL1Count) || 1)
  const maxSubagents = m === 1 ? 3 : m === 2 ? 2 : 1
  const scopeHint = isolated
    ? 'You are running inside an isolated git worktree; keep any subagent edits disjoint by file.'
    : 'For read-only scans or disjoint file edits, you may spawn parallel subagents using fast/lightweight sub-models.'
  return {
    maxSubagents,
    note: `[Parallel Subagent Budget: up to ${maxSubagents} internal subagent(s) allowed (global M×N<=6). ${scopeHint}]`
  }
}
