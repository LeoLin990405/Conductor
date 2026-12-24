import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'

import {
  diffChangedFiles,
  isWorkbenchArtifactPath,
  mergeChangedFileLists
} from './chat-store.mjs'

const execFileAsync = promisify(execFile)

export { diffChangedFiles, isWorkbenchArtifactPath, mergeChangedFileLists }

export async function readGitDiffStat(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return ''
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, 'diff', '--stat'], { timeout: 4000 })
    return String(stdout || '').trim().slice(0, 1200)
  } catch {
    return ''
  }
}

export async function readGitHead(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return null
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, 'rev-parse', 'HEAD'], { timeout: 2500 })
    const sha = String(stdout || '').trim()
    return /^[0-9a-f]{7,40}$/i.test(sha) ? sha : null
  } catch {
    return null
  }
}

export async function readGitCommittedChangedFiles(cwd, beforeHead) {
  if (!cwd || !beforeHead || !fs.existsSync(cwd)) return []
  try {
    const afterHead = await readGitHead(cwd)
    if (!afterHead || afterHead === beforeHead) return []
    const { stdout } = await execFileAsync('git', ['-C', cwd, 'diff', '--name-status', `${beforeHead}..${afterHead}`], {
      timeout: 3500
    })
    const rows = []
    for (const line of String(stdout || '').split(/\r?\n/)) {
      const parts = line.trim().split('\t')
      if (parts.length < 2) continue
      const status = (parts[0] || 'M').slice(0, 2).trim() || 'M'
      const rel = (parts.at(-1) || '').trim()
      if (!rel || isWorkbenchArtifactPath(rel)) continue
      rows.push({ status, path: rel })
      if (rows.length >= 60) break
    }
    return rows
  } catch {
    return []
  }
}

export async function readGitChangedFiles(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return []
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, 'status', '--porcelain'], { timeout: 3500 })
    const rows = []
    for (const l of String(stdout || '').split(/\r?\n/)) {
      if (l.length < 4) continue
      const status = l.slice(0, 2).trim() || 'M'
      let rel = l.slice(3).trim()
      if (rel.includes(' -> ')) rel = rel.split(' -> ').at(-1).trim()
      rel = rel.replace(/^"(.*)"$/, '$1')
      if (!rel || isWorkbenchArtifactPath(rel)) continue
      let mtimeMs = null
      try {
        mtimeMs = fs.statSync(path.join(cwd, rel)).mtimeMs
      } catch {
        mtimeMs = null
      }
      rows.push({ status, path: rel, mtimeMs })
      if (rows.length >= 60) break
    }
    return rows
  } catch {
    return []
  }
}


function stripWorkerDiagnosticLines(raw = '') {
  const str = String(raw || '')
  if (!/\[sa-worker(?::[a-z_-]+)?\]/.test(str)) return str
  return str
    .replace(/^[ \t]*\[sa-worker(?::[a-z_-]+)?\][^\n]*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function readBestDiskEvidence(primaryText = '', { outputFilePath = '', digestPath = '', logPath = '' } = {}, maxChars = 8000) {
  let best = stripWorkerDiagnosticLines(primaryText)
  const candidates = [outputFilePath, digestPath, logPath].filter((fp) => typeof fp === 'string' && fp.trim())
  for (const fp of candidates) {
    try {
      if (!fs.existsSync(fp)) continue
      const diskOut = stripWorkerDiagnosticLines(fs.readFileSync(fp, 'utf8'))
      if (diskOut.length > best.length) {
        best = diskOut
      }
    } catch {
      // ignore unreadable scratch file
    }
  }
  return sliceReportExcerpt(best, maxChars)
}

/**
 * Product Principle #2: Build a complete `[End-of-Run Full Manifest]` block when the last active
 * background job of a thread finishes (`activeJobs.length === 0`), summarizing all batch workers
 * (title, agent, model, elapsed, status, branch/merge, changed files, review verdict, errors)
 * so the Brain outputs ONE complete structured delivery ledger.
 */

export function sliceReportExcerpt(rawText, maxChars = 2600) {
  const text = String(rawText || '')
  const limit = Math.max(400, Number(maxChars || 2600))
  if (text.length <= limit) return text
  const sep = '\n...\n'
  const usable = limit - sep.length * 2
  const headLen = Math.floor(usable * 0.45)
  const midLen = Math.floor(usable * 0.25)
  const tailLen = usable - headLen - midLen
  const midStart = Math.max(headLen, Math.floor((text.length - midLen) / 2))
  return `${text.slice(0, headLen)}${sep}${text.slice(midStart, midStart + midLen)}${sep}${text.slice(-tailLen)}`
}


export function extractCandidateRepoPaths(command = '', outputFilePath = '') {
  const out = new Set()
  if (outputFilePath) out.add(String(outputFilePath).trim())
  const raw = String(command || '')
  const pathRe = /\b((?:extensions|worker|editor|src|packages|apps|tests|bin|docs|scripts)\/[a-zA-Z0-9._/-]+\.[a-zA-Z0-9]{1,8})\b/g
  let m
  while ((m = pathRe.exec(raw)) !== null) {
    if (m[1]) out.add(m[1])
    if (out.size >= 12) break
  }
  return Array.from(out)
}

