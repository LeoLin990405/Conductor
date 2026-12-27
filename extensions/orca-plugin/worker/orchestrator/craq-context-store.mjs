/**
 * worker/orchestrator/craq-context-store.mjs — CRAQ 3-Tier Shared Context & File Leases (v15.0.0)
 *
 * Pure leaf module (zero sibling orchestrator imports — ONLY node:* built-ins).
 * Implements 3FS Pillars 3 & 4:
 *   - Atomic 0600 symlink-safe store at `<scratchDir>/craq-context.json`
 *   - Disjoint File Leases (`acquireFileLeases`, `releaseFileLeases`, `listActiveFileLeases`)
 *   - CRAQ Write-Chain / Read-Any (`proposeDirtyFact`, `commitFactTail`, `detectContextDrift`)
 *   - 3-Tier Context Manifest (`renderThreeTierContextManifest`, `writeCraqManifestFile`)
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const CRAQ_SCHEMA_VERSION = 1
export const CRAQ_CONTEXT_FILENAME = 'craq-context.json'
export const CRAQ_MANIFEST_FILENAME = 'craq-manifest.md'
export const DEFAULT_FILE_LEASE_TTL_MS = 30 * 60_000
export const MAX_FACT_SUMMARY_CHARS = 240
export const DEFAULT_MANIFEST_MAX_CHARS = 3200

export const CRAQ_FACT_STATES = Object.freeze(['dirty', 'committed', 'superseded'])
export const CRAQ_FACT_KINDS = Object.freeze(['contract', 'root_cause', 'commit', 'constraint', 'finding'])

const FACT_STATE_SET = new Set(CRAQ_FACT_STATES)
const FACT_KIND_SET = new Set(CRAQ_FACT_KINDS)
const FACT_KIND_WEIGHT = Object.freeze({ contract: 20, constraint: 16, root_cause: 14, commit: 10, finding: 6 })

const safeTs = (nowMs) => (Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Math.floor(Number(nowMs)) : Date.now())

export function normalizeCraqFilePath(raw) {
  return String(raw || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/').replace(/\/+$/, '')
}

const UNEXPANDED_OR_SYSTEM_LEASE_RE = /^(?:\$\{?[A-Z_][A-Z0-9_]*\}?\/|SA_SCRATCH_DIR\/|\/\.local\/|\.local\/)/

function normalizeFileList(files) {
  if (!Array.isArray(files)) return []
  const out = []
  const seen = new Set()
  for (const item of files) {
    const rawTrimmed = String(item || '').trim()
    if (!rawTrimmed || UNEXPANDED_OR_SYSTEM_LEASE_RE.test(rawTrimmed)) continue
    const norm = normalizeCraqFilePath(rawTrimmed)
    if (norm && !UNEXPANDED_OR_SYSTEM_LEASE_RE.test(norm) && !seen.has(norm)) {
      seen.add(norm)
      out.push(norm)
    }
  }
  return out
}

function capFactSummary(raw, maxLen = MAX_FACT_SUMMARY_CHARS) {
  const s = String(raw || '').replace(/\s+/g, ' ').trim()
  return s.length <= maxLen ? s : `${s.slice(0, Math.max(0, maxLen - 3)).trimEnd()}...`
}

const pathsOverlap = (a, b) => Boolean(a && b && (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)))

function rejectIfSymlink(targetPath, label) {
  try {
    const lst = fs.lstatSync(targetPath)
    if (lst.isSymbolicLink()) throw new Error(`CRAQ store refuses symbolic link for ${label}: ${targetPath}`)
    return lst
  } catch (err) {
    if (err && err.code === 'ENOENT') return null
    throw err
  }
}

function atomicWritePrivateFile(scratchDir, filename, payload) {
  if (!scratchDir || typeof scratchDir !== 'string') throw new Error('CRAQ store requires a non-empty scratchDir path')
  const absDir = path.resolve(scratchDir)
  const dirBefore = rejectIfSymlink(absDir, 'scratchDir')
  if (dirBefore && !dirBefore.isDirectory()) throw new Error(`CRAQ scratchDir is not a directory: ${absDir}`)
  if (!dirBefore) fs.mkdirSync(absDir, { recursive: true, mode: 0o700 })
  const dirAfter = rejectIfSymlink(absDir, 'scratchDir')
  if (!dirAfter || !dirAfter.isDirectory()) throw new Error(`CRAQ scratchDir invalid: ${absDir}`)

  const destPath = path.join(absDir, filename)
  const destStat = rejectIfSymlink(destPath, filename)
  if (destStat && !destStat.isFile()) throw new Error(`CRAQ target path is not a regular file: ${destPath}`)

  const stagingPath = path.join(absDir, `.${filename}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`)
  try {
    fs.writeFileSync(stagingPath, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    if (process.platform !== 'win32') fs.chmodSync(stagingPath, 0o600)
    rejectIfSymlink(destPath, filename)
    fs.renameSync(stagingPath, destPath)
    return destPath
  } catch (err) {
    try {
      fs.unlinkSync(stagingPath)
    } catch {
      // ignore cleanup error
    }
    throw err
  }
}

function sanitizeLeaseEntry(entry) {
  if (!entry || typeof entry !== 'object' || !Number.isFinite(Number(entry.expiresAt))) return null
  return {
    chunkId: String(entry.chunkId || '').trim(),
    jobId: String(entry.jobId || '').trim(),
    agentId: String(entry.agentId || '').trim(),
    acquiredAt: Number.isFinite(Number(entry.acquiredAt)) ? Math.floor(Number(entry.acquiredAt)) : 0,
    expiresAt: Math.floor(Number(entry.expiresAt))
  }
}

function sanitizeFactEntry(entry) {
  if (!entry || typeof entry !== 'object') return null
  const id = String(entry.id || '').trim()
  if (!id) return null
  return {
    id,
    chunkId: String(entry.chunkId || '').trim(),
    state: FACT_STATE_SET.has(entry.state) ? entry.state : 'dirty',
    kind: FACT_KIND_SET.has(entry.kind) ? entry.kind : 'finding',
    module: String(entry.module || '').trim(),
    files: normalizeFileList(entry.files),
    summary: capFactSummary(entry.summary || ''),
    commitSha: String(entry.commitSha || '').trim(),
    proposedBy: String(entry.proposedBy || '').trim(),
    proposedAt: Number.isFinite(Number(entry.proposedAt)) ? Math.floor(Number(entry.proposedAt)) : 0,
    verifiedBy: String(entry.verifiedBy || '').trim(),
    committedAt:
      entry.committedAt != null && Number.isFinite(Number(entry.committedAt)) ? Math.floor(Number(entry.committedAt)) : null,
    epoch: Number.isFinite(Number(entry.epoch)) ? Math.max(0, Math.floor(Number(entry.epoch))) : 0
  }
}

export function createEmptyCraqStore({ mainHead = '', nowMs = Date.now() } = {}) {
  return {
    schemaVersion: CRAQ_SCHEMA_VERSION,
    contextEpoch: 0,
    mainHead: String(mainHead || '').trim(),
    updatedAt: safeTs(nowMs),
    leases: {},
    facts: []
  }
}

export function normalizeCraqStore(raw, { mainHead = '', nowMs = Date.now() } = {}) {
  const base = createEmptyCraqStore({ mainHead, nowMs })
  if (!raw || typeof raw !== 'object') return base

  const leases = {}
  if (raw.leases && typeof raw.leases === 'object' && !Array.isArray(raw.leases)) {
    for (const [k, v] of Object.entries(raw.leases)) {
      const key = normalizeCraqFilePath(k)
      const val = sanitizeLeaseEntry(v)
      if (key && val) leases[key] = val
    }
  }
  return {
    schemaVersion: CRAQ_SCHEMA_VERSION,
    contextEpoch: Number.isFinite(Number(raw.contextEpoch)) ? Math.max(0, Math.floor(Number(raw.contextEpoch))) : 0,
    mainHead: String(raw.mainHead || mainHead || '').trim(),
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Math.floor(Number(raw.updatedAt)) : base.updatedAt,
    leases,
    facts: Array.isArray(raw.facts) ? raw.facts.map(sanitizeFactEntry).filter(Boolean) : []
  }
}

export const resolveCraqContextPath = (scratchDir) => path.join(path.resolve(String(scratchDir || '')), CRAQ_CONTEXT_FILENAME)

export function loadCraqContextStore(scratchDir, { mainHead = '', nowMs = Date.now() } = {}) {
  const absDir = path.resolve(String(scratchDir || ''))
  rejectIfSymlink(absDir, 'scratchDir')
  const filePath = path.join(absDir, CRAQ_CONTEXT_FILENAME)
  const st = rejectIfSymlink(filePath, CRAQ_CONTEXT_FILENAME)
  if (!st) return createEmptyCraqStore({ mainHead, nowMs })
  if (!st.isFile()) throw new Error(`CRAQ context path is not a regular file: ${filePath}`)
  try {
    return normalizeCraqStore(JSON.parse(fs.readFileSync(filePath, 'utf8')), { mainHead, nowMs })
  } catch {
    return createEmptyCraqStore({ mainHead, nowMs })
  }
}

export function saveCraqContextStore(store, scratchDir, { nowMs = Date.now() } = {}) {
  const normalized = normalizeCraqStore(store, { nowMs })
  normalized.updatedAt = safeTs(nowMs)
  if (store && typeof store === 'object') {
    store.schemaVersion = normalized.schemaVersion
    store.updatedAt = normalized.updatedAt
  }
  return atomicWritePrivateFile(scratchDir, CRAQ_CONTEXT_FILENAME, `${JSON.stringify(normalized, null, 2)}\n`)
}

function ensureStoreShape(store, ts) {
  if (!store || typeof store !== 'object') throw new Error('CRAQ store object is required')
  if (!store.leases || typeof store.leases !== 'object' || Array.isArray(store.leases)) store.leases = {}
  if (!Array.isArray(store.facts)) store.facts = []
  if (!Number.isFinite(Number(store.contextEpoch))) store.contextEpoch = 0
  if (typeof store.mainHead !== 'string') store.mainHead = String(store.mainHead || '').trim()
  if (!Number.isFinite(Number(store.schemaVersion))) store.schemaVersion = CRAQ_SCHEMA_VERSION
  if (!Number.isFinite(Number(store.updatedAt))) store.updatedAt = ts
}

function isSameLeaseOwner(existing, { chunkId, jobId }) {
  const exC = String(existing?.chunkId || '').trim()
  const exJ = String(existing?.jobId || '').trim()
  if (chunkId && exC) return chunkId === exC
  if (jobId && exJ) return jobId === exJ
  return false
}

/**
 * Purge expired leases from `store.leases` and return live lease map.
 */
export function listActiveFileLeases(store, nowMs = Date.now()) {
  const ts = safeTs(nowMs)
  ensureStoreShape(store, ts)
  const active = {}
  for (const [filePath, lease] of Object.entries(store.leases)) {
    const clean = sanitizeLeaseEntry(lease)
    if (!clean || clean.expiresAt <= ts) {
      delete store.leases[filePath]
    } else {
      active[filePath] = { ...clean }
    }
  }
  return active
}

/**
 * Atomically acquire disjoint file leases; rejects with conflicts without partial mutation.
 */
export function acquireFileLeases(
  store,
  { chunkId = '', jobId = '', agentId = '', files = [], ttlMs = DEFAULT_FILE_LEASE_TTL_MS, nowMs = Date.now() } = {}
) {
  const ts = safeTs(nowMs)
  ensureStoreShape(store, ts)
  const active = listActiveFileLeases(store, ts)
  const cId = String(chunkId || '').trim()
  const jId = String(jobId || '').trim()
  const aId = String(agentId || '').trim()
  const normFiles = normalizeFileList(files)
  const safeTtl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Math.floor(Number(ttlMs)) : DEFAULT_FILE_LEASE_TTL_MS

  if (normFiles.length === 0) return { ok: true, acquired: [], conflicts: [], activeLeases: active }

  const conflicts = []
  for (const reqFile of normFiles) {
    for (const [heldFile, heldLease] of Object.entries(active)) {
      if (!pathsOverlap(reqFile, heldFile) || isSameLeaseOwner(heldLease, { chunkId: cId, jobId: jId })) continue
      conflicts.push({ file: reqFile, conflictingLeasePath: heldFile, heldBy: { ...heldLease } })
      break
    }
  }
  if (conflicts.length > 0) return { ok: false, acquired: [], conflicts, activeLeases: active }

  const rec = { chunkId: cId, jobId: jId, agentId: aId, acquiredAt: ts, expiresAt: ts + safeTtl }
  for (const f of normFiles) {
    store.leases[f] = { ...rec }
    active[f] = { ...rec }
  }
  store.updatedAt = ts
  return { ok: true, acquired: normFiles, conflicts: [], activeLeases: active }
}

/**
 * Release active leases on chunk completion or cancellation.
 */
export function releaseFileLeases(store, { chunkId = '', jobId = '', files = null, nowMs = Date.now() } = {}) {
  const ts = safeTs(nowMs)
  ensureStoreShape(store, ts)
  const cId = String(chunkId || '').trim()
  const jId = String(jobId || '').trim()
  if (!cId && !jId) return { released: [], remainingCount: Object.keys(store.leases).length }
  const fileFilter = Array.isArray(files) ? new Set(normalizeFileList(files)) : null

  const released = []
  for (const [filePath, lease] of Object.entries(store.leases)) {
    if (fileFilter && !fileFilter.has(filePath)) continue
    const lC = String(lease?.chunkId || '').trim()
    const lJ = String(lease?.jobId || '').trim()
    const matches =
      cId && jId
        ? lC && lJ
          ? lC === cId && lJ === jId
          : (lC && lC === cId) || (lJ && lJ === jId)
        : cId
          ? lC === cId
          : lJ === jId
    if (matches) {
      delete store.leases[filePath]
      released.push(filePath)
    }
  }
  if (released.length > 0) store.updatedAt = ts
  return { released, remainingCount: Object.keys(store.leases).length }
}

/**
 * CRAQ Head write: append a `dirty` fact (summary capped <= 240 chars).
 */
export function proposeDirtyFact(
  store,
  { chunkId = '', kind = 'finding', module = '', files = [], summary = '', commitSha = '', proposedBy = '', nowMs = Date.now() } = {}
) {
  const ts = safeTs(nowMs)
  ensureStoreShape(store, ts)
  const fact = {
    id: `fact_${ts.toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    chunkId: String(chunkId || '').trim(),
    state: 'dirty',
    kind: FACT_KIND_SET.has(kind) ? kind : 'finding',
    module: String(module || '').trim(),
    files: normalizeFileList(files),
    summary: capFactSummary(summary, MAX_FACT_SUMMARY_CHARS),
    commitSha: String(commitSha || '').trim(),
    proposedBy: String(proposedBy || '').trim(),
    proposedAt: ts,
    verifiedBy: '',
    committedAt: null,
    epoch: Math.max(0, Math.floor(Number(store.contextEpoch || 0)))
  }
  store.facts.push(fact)
  store.updatedAt = ts
  return fact
}

/**
 * CRAQ Chain Tail commit: promotes matching dirty facts on APPROVE (+1 contextEpoch)
 * or marks them `superseded` on REJECT / CHANGES_REQUESTED.
 */
export function commitFactTail(
  store,
  { factId = '', chunkId = '', verifiedBy = '', verdict = 'APPROVE', mainHead = '', commitSha = '', nowMs = Date.now() } = {}
) {
  const ts = safeTs(nowMs)
  ensureStoreShape(store, ts)
  const fId = String(factId || '').trim()
  const cId = String(chunkId || '').trim()
  const v = String(verdict || 'APPROVE').trim().toUpperCase()
  const isApprove = v === 'APPROVE' || v === 'APPROVED'
  const isReject = ['REJECT', 'REJECTED', 'CHANGES_REQUESTED', 'BLOCK', 'FAIL'].includes(v)
  if (!isApprove && !isReject) throw new Error(`Unsupported CRAQ tail verdict: ${verdict}`)

  const matched = store.facts.filter((f) => {
    if (!f || f.state !== 'dirty') return false
    if (fId && cId) return f.id === fId && f.chunkId === cId
    return fId ? f.id === fId : cId ? f.chunkId === cId : false
  })
  if (matched.length === 0) {
    return { ok: false, action: 'noop', verdict: v, contextEpoch: store.contextEpoch, mainHead: store.mainHead, updatedFactIds: [], facts: [] }
  }

  const verifier = String(verifiedBy || 'craq-tail-verifier').trim()
  const cleanHead = String(mainHead || '').trim()
  const cleanSha = String(commitSha || '').trim()

  if (isApprove) {
    store.contextEpoch = Math.max(0, Math.floor(Number(store.contextEpoch || 0))) + 1
    if (cleanHead) store.mainHead = cleanHead
    for (const f of matched) {
      f.state = 'committed'
      f.verifiedBy = verifier
      f.committedAt = ts
      f.epoch = store.contextEpoch
      if (cleanSha && !f.commitSha) f.commitSha = cleanSha
    }
    store.updatedAt = ts
    return { ok: true, action: 'committed', verdict: 'APPROVE', contextEpoch: store.contextEpoch, mainHead: store.mainHead, updatedFactIds: matched.map((f) => f.id), facts: matched }
  }

  for (const f of matched) {
    f.state = 'superseded'
    f.verifiedBy = verifier
    f.committedAt = ts
  }
  store.updatedAt = ts
  return { ok: true, action: 'superseded', verdict: v, contextEpoch: store.contextEpoch, mainHead: store.mainHead, updatedFactIds: matched.map((f) => f.id), facts: matched }
}

/**
 * Detect whether mainHead or contextEpoch has drifted since a worker started.
 */
export function detectContextDrift({ baseMainHead = '', baseEpoch = 0, currentMainHead = '', currentEpoch = 0 } = {}) {
  const bHead = String(baseMainHead || '').trim()
  const cHead = String(currentMainHead || '').trim()
  const headChanged = Boolean(bHead && cHead && bHead !== cHead)
  const epochDelta =
    Number.isFinite(Number(baseEpoch)) && Number.isFinite(Number(currentEpoch))
      ? Math.floor(Number(currentEpoch) - Number(baseEpoch))
      : 0
  if (!headChanged && epochDelta === 0) return { drifted: false, headChanged: false, epochDelta: 0, advisory: '' }

  const reasons = []
  if (headChanged) reasons.push(`mainHead moved ${bHead.slice(0, 10)} -> ${cHead.slice(0, 10)}`)
  if (epochDelta !== 0) reasons.push(`contextEpoch delta ${epochDelta > 0 ? `+${epochDelta}` : String(epochDelta)}`)
  return {
    drifted: true,
    headChanged,
    epochDelta,
    advisory: `Context drifted (${reasons.join(', ')}); re-read CRAQ manifest and rebase before merging.`
  }
}

function scoreFactRelevance(fact, { targetFiles, targetDirs, focusModule, includeDirty }) {
  let score = (FACT_KIND_WEIGHT[fact.kind] ?? 5) + (includeDirty && fact.state === 'dirty' ? 60 : 0)
  const fMod = String(fact.module || '').trim().toLowerCase()
  if (focusModule && fMod) score += fMod === focusModule ? 50 : fMod.includes(focusModule) || focusModule.includes(fMod) ? 25 : 0
  if (targetFiles.size > 0 && Array.isArray(fact.files)) {
    let direct = 0
    let dir = 0
    for (const f of fact.files) {
      if (targetFiles.has(f)) direct += 1
      else if (targetDirs.has(path.posix.dirname(f))) dir += 1
    }
    score += Math.min(3, direct) * 100 + Math.min(3, dir) * 35
  }
  return score
}

function formatFactLine(fact) {
  const tag = fact.state === 'dirty' ? '[DIRTY pending-tail]' : `[COMMITTED e${fact.epoch}]`
  const mod = fact.module ? `[${fact.module}] ` : ''
  const meta = [
    fact.chunkId && `chunk=${fact.chunkId}`,
    fact.files.length > 0 && `files=${fact.files.slice(0, 2).join(',')}${fact.files.length > 2 ? `+${fact.files.length - 2}` : ''}`,
    fact.commitSha && `sha=${fact.commitSha.slice(0, 8)}`
  ].filter(Boolean)
  return `- ${tag} (${fact.kind}) ${mod}${fact.summary}${meta.length > 0 ? ` (${meta.join('; ')})` : ''}`
}

/**
 * Render the 3-Tier CRAQ Context Manifest (L0 goal/epoch/leases/drift, L1 ranked facts with
 * reviewer dirty visibility vs implementer committed-only isolation, L2 cold chunk pointers).
 */
export function renderThreeTierContextManifest({
  store,
  backlogL0 = '',
  role = 'implement',
  targetFiles = [],
  focusModule = '',
  baseMainHead = '',
  baseEpoch = null,
  maxChars = DEFAULT_MANIFEST_MAX_CHARS,
  nowMs = Date.now()
} = {}) {
  const ts = safeTs(nowMs)
  const normStore = normalizeCraqStore(store, { nowMs: ts })
  const normRole = String(role || 'implement').trim().toLowerCase()
  const includeDirty = normRole === 'review' || normRole === 'reviewer'
  const budget = Math.max(240, Math.floor(Number(maxChars) || DEFAULT_MANIFEST_MAX_CHARS))

  const leaseEntries = Object.entries(normStore.leases)
    .filter(([, l]) => l.expiresAt > ts)
    .sort(([a], [b]) => a.localeCompare(b))
  const drift = detectContextDrift({
    baseMainHead,
    baseEpoch: baseEpoch == null ? normStore.contextEpoch : baseEpoch,
    currentMainHead: normStore.mainHead,
    currentEpoch: normStore.contextEpoch
  })

  // L0
  const l0Lines = [
    '# CRAQ 3-Tier Context Manifest',
    '## L0: Goal, Epoch & Active File Leases',
    `- contextEpoch: ${normStore.contextEpoch} | mainHead: ${normStore.mainHead || '(unset)'} | role: ${normRole} | isolation: ${includeDirty ? 'committed+dirty(tail-review)' : 'committed-only'}`
  ]
  const cleanGoal = String(backlogL0 || '').trim().replace(/\r?\n/g, ' ')
  if (cleanGoal) l0Lines.push(`- Goal L0: ${capFactSummary(cleanGoal, Math.min(600, Math.floor(budget * 0.35)))}`)
  if (drift.drifted) l0Lines.push(`- DRIFT WARNING: ${drift.advisory}`)

  const maxLeasesInL0 = budget < 1200 ? 4 : 12
  if (leaseEntries.length === 0) {
    l0Lines.push('- Active File Leases: (none)')
  } else {
    l0Lines.push(`- Active File Leases (${leaseEntries.length}):`)
    for (const [fp, l] of leaseEntries.slice(0, maxLeasesInL0)) {
      const ttlMin = Math.max(1, Math.ceil((l.expiresAt - ts) / 60_000))
      const owner = [l.chunkId && `chunk=${l.chunkId}`, l.jobId && `job=${l.jobId}`, l.agentId && `agent=${l.agentId}`].filter(Boolean).join(' ')
      l0Lines.push(`  - ${fp} (${owner || 'leased'}, ttl~${ttlMin}m)`)
    }
    if (leaseEntries.length > maxLeasesInL0) l0Lines.push(`  - ... (+${leaseEntries.length - maxLeasesInL0} more active leases)`)
  }
  const l0Block = l0Lines.join('\n')

  // L1 (Read-Any isolation + relevance ranking)
  const targetSet = new Set(normalizeFileList(targetFiles))
  const targetDirs = new Set([...targetSet].map((f) => path.posix.dirname(f)).filter((d) => d && d !== '.'))
  const focusMod = String(focusModule || '').trim().toLowerCase()
  const rankedFacts = normStore.facts
    .filter((f) => f.state === 'committed' || (includeDirty && f.state === 'dirty'))
    .map((fact) => ({ fact, score: scoreFactRelevance(fact, { targetFiles: targetSet, targetDirs, focusModule: focusMod, includeDirty }) }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.fact.epoch - a.fact.epoch ||
        (b.fact.committedAt || b.fact.proposedAt || 0) - (a.fact.committedAt || a.fact.proposedAt || 0) ||
        a.fact.id.localeCompare(b.fact.id)
    )

  // L2 cold chunk pointers
  const pointers = []
  const seenChunks = new Set()
  for (const { fact } of rankedFacts) {
    if (fact.chunkId && !seenChunks.has(fact.chunkId)) {
      seenChunks.add(fact.chunkId)
      pointers.push(`- scratch/chunks/${fact.chunkId}.md (${fact.state})`)
    }
  }
  for (const [, l] of leaseEntries) {
    if (l.chunkId && !seenChunks.has(l.chunkId)) {
      seenChunks.add(l.chunkId)
      pointers.push(`- scratch/chunks/${l.chunkId}.md (leased)`)
    }
  }

  const l1Header = '\n\n## L1: CRAQ Facts\n'
  const l2Header = '\n\n## L2: Cold Chunk Pointers\n'
  const l2Candidates = pointers.length > 0 ? pointers.slice(0, 10) : ['- (none)']
  const maxL2 = Math.max(80, Math.floor((budget - l0Block.length) * 0.25))
  const keptL2 = []
  let l2Acc = l2Header.length
  for (const line of l2Candidates) {
    if (l2Acc + line.length + 1 > maxL2 && keptL2.length > 0) break
    keptL2.push(line)
    l2Acc += line.length + 1
  }
  const l2Block = `${l2Header}${keptL2.length > 0 ? keptL2.join('\n') : '- (trimmed)'}`

  const remL1 = Math.max(0, budget - l0Block.length - l2Block.length - l1Header.length)
  const l1Lines = []
  if (rankedFacts.length === 0) {
    l1Lines.push(includeDirty ? '- (no committed or dirty facts yet)' : '- (no committed facts yet)')
  } else {
    let used = 0
    let omitted = 0
    for (const { fact } of rankedFacts) {
      const line = formatFactLine(fact)
      const cost = line.length + (l1Lines.length > 0 ? 1 : 0)
      if ((used + cost > remL1 - 28 && l1Lines.length > 0) || used + cost > remL1) omitted += 1
      else {
        l1Lines.push(line)
        used += cost
      }
    }
    if (omitted > 0 && used + 28 <= remL1) l1Lines.push(`- ... (+${omitted} more facts)`)
  }

  const combined = `${l0Block}${l1Header}${l1Lines.join('\n')}${l2Block}`
  return combined.length <= budget ? combined : `${combined.slice(0, Math.max(0, budget - 3)).trimEnd()}...`
}

/**
 * Render and atomically write `<scratchDir>/craq-manifest.md` (0600, symlink-safe).
 */
export function writeCraqManifestFile(store, scratchDir, opts = {}) {
  const content = renderThreeTierContextManifest({ store, ...opts })
  const payload = `${content}\n`
  const outPath = atomicWritePrivateFile(scratchDir, CRAQ_MANIFEST_FILENAME, payload)
  return {
    path: outPath,
    content,
    bytes: Buffer.byteLength(payload, 'utf8'),
    contextEpoch: Math.max(0, Math.floor(Number(store?.contextEpoch || 0)))
  }
}
