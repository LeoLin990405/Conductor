#!/usr/bin/env node
/**
 * scripts/check-shared-modules.mjs — Deterministic Shared-Module Parity Guard (v12.0)
 *
 * Orca installs each extension directory (`extensions/orca-plugin`, `extensions/orca-toolkit`,
 * `extensions/orca-codexbar-status`) as a standalone plugin bundle, so cross-plugin symlinks or
 * relative `../other-plugin` imports cannot be used safely. Instead, any mirrored shared worker
 * modules are kept as standalone regular files with a single canonical source, and this
 * deterministic parity check enforces byte-for-byte identity.
 *
 * Since v12.8.0 (`orca-workspace-views` merged into `orca-toolkit`), `workbench-opener.mjs`
 * lives as a single canonical file inside `extensions/orca-toolkit/worker/workbench-opener.mjs`
 * with zero cross-plugin duplicates (`SHARED_MODULE_PAIRS` is empty until another pair is needed).
 *
 * Usage:
 *   node scripts/check-shared-modules.mjs          # verify byte-identical parity (exit 0 / 1)
 *   node scripts/check-shared-modules.mjs --sync   # copy canonical -> mirror(s), then re-verify
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = path.resolve(__dirname, '..')

export const SHARED_MODULE_PAIRS = Object.freeze([])

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

export function checkSharedModules({
  rootDir = REPO_ROOT,
  pairs = SHARED_MODULE_PAIRS,
  sync = false
} = {}) {
  const results = []
  const errors = []

  for (const pair of pairs) {
    const canonicalPath = path.resolve(rootDir, pair.canonical)
    let canonicalStat
    try {
      canonicalStat = fs.lstatSync(canonicalPath)
    } catch {
      errors.push(`[${pair.id}] canonical file missing: ${pair.canonical}`)
      continue
    }
    if (canonicalStat.isSymbolicLink() || !canonicalStat.isFile()) {
      errors.push(`[${pair.id}] canonical must be a regular standalone file (not symlink): ${pair.canonical}`)
      continue
    }
    const canonicalBuf = fs.readFileSync(canonicalPath)
    if (canonicalBuf.length === 0) {
      errors.push(`[${pair.id}] canonical file is empty: ${pair.canonical}`)
      continue
    }
    const canonicalHash = sha256Hex(canonicalBuf)

    for (const mirrorRel of pair.mirrors) {
      const mirrorPath = path.resolve(rootDir, mirrorRel)
      if (sync) {
        fs.mkdirSync(path.dirname(mirrorPath), { recursive: true })
        fs.writeFileSync(mirrorPath, canonicalBuf)
      }
      let mirrorStat
      try {
        mirrorStat = fs.lstatSync(mirrorPath)
      } catch {
        errors.push(`[${pair.id}] mirror file missing: ${mirrorRel}`)
        continue
      }
      if (mirrorStat.isSymbolicLink() || !mirrorStat.isFile()) {
        errors.push(
          `[${pair.id}] mirror must be a regular standalone file (symlinks break Orca per-plugin install): ${mirrorRel}`
        )
        continue
      }
      const mirrorBuf = fs.readFileSync(mirrorPath)
      const mirrorHash = sha256Hex(mirrorBuf)
      const identical = Buffer.compare(canonicalBuf, mirrorBuf) === 0
      results.push({
        id: pair.id,
        canonical: pair.canonical,
        mirror: mirrorRel,
        bytes: canonicalBuf.length,
        canonicalSha256: canonicalHash,
        mirrorSha256: mirrorHash,
        identical
      })
      if (!identical) {
        errors.push(
          `[${pair.id}] drift detected between ${pair.canonical} (${canonicalHash.slice(0, 12)}, ${canonicalBuf.length}B) and ${mirrorRel} (${mirrorHash.slice(0, 12)}, ${mirrorBuf.length}B). Run: node scripts/check-shared-modules.mjs --sync`
        )
      }
    }
  }

  return {
    ok: errors.length === 0,
    checkedPairs: results.length,
    results,
    errors
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const sync = process.argv.includes('--sync')
  const report = checkSharedModules({ sync })
  if (!report.ok) {
    for (const err of report.errors) {
      console.error(`FAIL: ${err}`)
    }
    process.exit(1)
  }
  if (report.results.length === 0) {
    console.log('OK: 0 cross-plugin mirrored module pairs (all shared modules consolidated)')
  }
  for (const r of report.results) {
    console.log(
      `OK: [${r.id}] ${r.canonical} === ${r.mirror} (${r.bytes} bytes, sha256:${r.canonicalSha256.slice(0, 12)})`
    )
  }
}
