/**
 * worker/knowledge/skill-hub.mjs — On-Demand Cold Skill Hub powered by `memfw notes` Engine (v8.14)
 *
 * Stores full third-party Agent Skill packs (e.g. `emilkowalski/skills`) in an isolated
 * cold store (`~/.conductor/skill-hub/`) instead of bloating every agent's always-loaded
 * system prompt. Uses `memfw notes index` & `memfw notes search` (SQLite FTS5 trigram +
 * jieba CJK + optional sqlite-vec hybrid + bge-reranker) over a dedicated derived SQLite DB
 * (`skill-hub.sqlite`) that is 100% isolated from the user's personal memory vault.
 */

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import {
  DEFAULT_SKILL_HUB_DIR,
  LOCAL_PACK_ID,
  auditRecalledSkills,
  copySafeSkillFiles,
  deriveBilingualEnrichment,
  discoverSkillsInRepoDir,
  evaluateSkillDispatchDomainGate,
  formatExperienceBlock,
  loadSkillHubRegistry,
  materializeSkillDispatchContext,
  normalizeLocalSkillSlug,
  normalizeSkillTags,
  normalizeTextForDedup,
  parseSkillFrontmatter,
  readSkillContent,
  refreshLocalPackSummary,
  renderBilingualSkillCard,
  resolveRegistrySkill,
  validateExperienceTriplet,
  writeJsonAtomicPrivate,
  writeLocalSkillAndCard
} from './skill-hub-materializer.mjs'

export {
  DEFAULT_SKILL_HUB_DIR,
  loadSkillHubRegistry,
  parseSkillFrontmatter,
  readSkillContent,
  renderBilingualSkillCard,
  validateExperienceTriplet
}

const execFileAsync = promisify(execFile)

const DEFAULT_MEMFW_CANDIDATES = [
  path.join(os.homedir(), '.local', 'bin', 'memfw'),
  '/opt/homebrew/bin/memfw',
  '/usr/local/bin/memfw',
  'memfw'
]

const ALLOWED_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

export function resolveMemfwBinary(explicitBin = null) {
  if (explicitBin === false) return null
  if (typeof explicitBin === 'string' && explicitBin.trim()) {
    return explicitBin.trim()
  }
  const envBin = process.env.MEMFW_BIN || process.env.SKILL_HUB_MEMFW_BIN
  if (envBin && fs.existsSync(envBin)) return envBin
  for (const cand of DEFAULT_MEMFW_CANDIDATES) {
    if (cand === 'memfw') return cand
    try {
      if (fs.existsSync(cand)) return cand
    } catch {
      // continue
    }
  }
  return null
}

export function normalizeRepoSpec(rawRepo) {
  const clean = String(rawRepo || '').trim()
  if (!clean) throw new Error('Repository spec is required (e.g. emilkowalski/skills)')
  const ghMatch = clean.match(/^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i)
  const slug = ghMatch ? ghMatch[1] : clean.replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '')
  if (!ALLOWED_REPO_RE.test(slug) || slug.includes('..')) {
    throw new Error(`Invalid repository spec "${clean}" (expected owner/repo)`)
  }
  return {
    slug,
    packId: slug.replace('/', '__').toLowerCase(),
    cloneUrl: `https://github.com/${slug}.git`
  }
}

function extractJsonFromMixedStdout(stdout) {
  const s = String(stdout || '').trim()
  if (!s) return null
  try {
    return JSON.parse(s)
  } catch {
    const idx = s.indexOf('{')
    if (idx >= 0) {
      try {
        return JSON.parse(s.slice(idx))
      } catch {
        return null
      }
    }
    return null
  }
}

function resolveEmbeddingFlags(opts = {}) {
  const endpoint = opts.embeddingEndpoint || process.env.SKILL_HUB_EMBEDDING_ENDPOINT || process.env.MEMFW_EMBEDDING_ENDPOINT || ''
  const model = opts.embeddingModel || process.env.SKILL_HUB_EMBEDDING_MODEL || process.env.MEMFW_EMBEDDING_MODEL || ''
  const rerankEndpoint = opts.rerankEndpoint || process.env.SKILL_HUB_RERANK_ENDPOINT || process.env.MEMFW_RERANK_ENDPOINT || ''
  const rerankModel = opts.rerankModel || process.env.SKILL_HUB_RERANK_MODEL || process.env.MEMFW_RERANK_MODEL || ''
  return { endpoint: endpoint.trim(), model: model.trim(), rerankEndpoint: rerankEndpoint.trim(), rerankModel: rerankModel.trim() }
}

/**
 * Rebuild or incrementally update the `memfw notes` derived SQLite index over `hubDir`.
 */
export async function indexSkillHubWithMemfw({
  hubDir = DEFAULT_SKILL_HUB_DIR,
  memfwBin = undefined,
  embeddingEndpoint = '',
  embeddingModel = '',
  execFileFn = execFileAsync
} = {}) {
  const bin = resolveMemfwBinary(memfwBin)
  const dbPath = path.join(hubDir, 'skill-hub.sqlite')
  if (!bin) {
    return { ok: false, engine: 'unavailable', dbPath, error: 'memfw binary not found' }
  }
  fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 })
  const emb = resolveEmbeddingFlags({ embeddingEndpoint, embeddingModel })
  const args = ['notes', 'index', '-r', hubDir, '--db', dbPath]
  if (emb.endpoint) {
    args.push('--endpoint', emb.endpoint)
    if (emb.model) args.push('--model', emb.model)
  }
  try {
    const { stdout } = await execFileFn(bin, args, { timeout: 60000, maxBuffer: 4 * 1024 * 1024 })
    const parsed = extractJsonFromMixedStdout(stdout)
    return {
      ok: true,
      engine: 'memfw-notes',
      bin,
      dbPath,
      counts: parsed?.counts || null,
      status: parsed?.status || null
    }
  } catch (err) {
    return {
      ok: false,
      engine: 'memfw-notes',
      bin,
      dbPath,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

/**
 * Ingest a local skill pack directory (already cloned or fixture dir) into `hubDir`,
 * generate bilingual cards, update `registry.json`, and run `memfw notes index`.
 */
export async function ingestSkillPackFromDir({
  sourceDir,
  repo,
  commit = '',
  hubDir = DEFAULT_SKILL_HUB_DIR,
  memfwBin = undefined,
  embeddingEndpoint = '',
  embeddingModel = '',
  execFileFn = execFileAsync
}) {
  const { slug, packId, cloneUrl } = normalizeRepoSpec(repo)
  const discovered = discoverSkillsInRepoDir(sourceDir)
  if (discovered.length === 0) {
    throw new Error(`No SKILL.md files discovered in ${slug}`)
  }

  const packsRoot = path.join(hubDir, 'packs')
  const cardsRoot = path.join(hubDir, 'cards')
  const packDest = path.join(packsRoot, packId)
  fs.mkdirSync(packsRoot, { recursive: true, mode: 0o700 })
  fs.mkdirSync(cardsRoot, { recursive: true, mode: 0o700 })

  // Clean previous pack files & cards for this packId before copying fresh snapshot
  fs.rmSync(packDest, { recursive: true, force: true })
  fs.mkdirSync(packDest, { recursive: true })
  for (const name of fs.readdirSync(cardsRoot)) {
    if (name.startsWith(`${packId}__`) && name.endsWith('.md')) {
      fs.unlinkSync(path.join(cardsRoot, name))
    }
  }

  const registry = loadSkillHubRegistry(hubDir)
  for (const [sid, meta] of Object.entries(registry.skills)) {
    if (meta?.packId === packId) delete registry.skills[sid]
  }

  const installedIds = []
  const nowIso = new Date().toISOString()

  for (const item of discovered) {
    const rawMd = fs.readFileSync(item.skillFile, 'utf8')
    const fm = parseSkillFrontmatter(rawMd)
    const skillName = (fm.name || item.skillName).replace(/[^A-Za-z0-9_.-]/g, '-').toLowerCase()
    const skillId = `${slug.split('/')[0].toLowerCase()}/${skillName}`
    const dstSkillDir = path.join(packDest, skillName)
    const copiedFiles = copySafeSkillFiles(item.dir, dstSkillDir)
    const extraFiles = copiedFiles.filter((f) => f !== 'SKILL.md')
    const sourceRelPath = `packs/${packId}/${skillName}/SKILL.md`

    const cardFile = path.join(cardsRoot, `${packId}__${skillName}.md`)
    const cardMd = renderBilingualSkillCard({
      skillId,
      packId,
      repo: slug,
      commit,
      skillName,
      description: fm.description,
      body: fm.body,
      sourceRelPath,
      extraFiles
    })
    fs.writeFileSync(cardFile, cardMd, 'utf8')

    const enrich = deriveBilingualEnrichment(skillName, fm.description, fm.body)
    registry.skills[skillId] = {
      skillId,
      name: skillName,
      packId,
      repo: slug,
      commit,
      description: fm.description || '',
      tags: Array.from(new Set([...fm.tags, ...enrich.tags])),
      relDir: `packs/${packId}/${skillName}`,
      skillRelPath: sourceRelPath,
      cardRelPath: `cards/${packId}__${skillName}.md`,
      extraFiles,
      bytes: Buffer.byteLength(rawMd, 'utf8'),
      updatedAt: nowIso
    }
    installedIds.push(skillId)
  }

  registry.packs[packId] = {
    packId,
    repo: slug,
    cloneUrl,
    commit,
    skillCount: installedIds.length,
    skillIds: installedIds,
    updatedAt: nowIso
  }
  registry.updatedAt = nowIso
  writeJsonAtomicPrivate(path.join(hubDir, 'registry.json'), registry)

  const indexResult = await indexSkillHubWithMemfw({
    hubDir,
    memfwBin,
    embeddingEndpoint,
    embeddingModel,
    execFileFn
  })

  return {
    ok: true,
    packId,
    repo: slug,
    commit,
    skillCount: installedIds.length,
    skillIds: installedIds,
    indexResult
  }
}

/**
 * Shallow-clone a GitHub skill repository into a temp staging dir and ingest it into Skill Hub.
 */
export async function addSkillPack({
  repo,
  ref = null,
  hubDir = DEFAULT_SKILL_HUB_DIR,
  memfwBin = undefined,
  embeddingEndpoint = '',
  embeddingModel = '',
  execFileFn = execFileAsync
}) {
  const { slug, cloneUrl } = normalizeRepoSpec(repo)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-skill-hub-clone-'))
  try {
    const cloneArgs = ['-c', 'http.version=HTTP/1.1', 'clone', '--depth', '1']
    if (ref && /^[A-Za-z0-9._/-]{1,80}$/.test(String(ref))) {
      cloneArgs.push('--branch', String(ref))
    }
    cloneArgs.push(cloneUrl, tmpDir)
    await execFileFn('git', cloneArgs, { timeout: 60000 })
    let commit = ''
    try {
      const { stdout } = await execFileFn('git', ['-C', tmpDir, 'rev-parse', '--short=12', 'HEAD'], { timeout: 5000 })
      commit = String(stdout || '').trim()
    } catch {
      commit = ''
    }
    return await ingestSkillPackFromDir({
      sourceDir: tmpDir,
      repo: slug,
      commit,
      hubDir,
      memfwBin,
      embeddingEndpoint,
      embeddingModel,
      execFileFn
    })
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

function mapNotePathToSkillId(notePath, registry) {
  const norm = String(notePath || '').replace(/\\/g, '/').replace(/^\/+/, '')
  for (const [sid, meta] of Object.entries(registry.skills || {})) {
    if (meta.cardRelPath === norm || meta.skillRelPath === norm) return sid
    if (meta.relDir && (norm === meta.relDir || norm.startsWith(`${meta.relDir}/`))) return sid
  }
  return null
}

function tokenizeQuery(q) {
  const s = String(q || '').toLowerCase()
  const latin = s.match(/[a-z0-9_-]{2,}/g) || []
  const cjkRuns = s.match(/[\u4e00-\u9fff]{2,}/g) || []
  const cjkBigrams = []
  for (const run of cjkRuns) {
    cjkBigrams.push(run)
    for (let i = 0; i < run.length - 1; i += 1) {
      cjkBigrams.push(run.slice(i, i + 2))
    }
  }
  return Array.from(new Set([...latin, ...cjkBigrams]))
}

function localLexicalRecall(query, registry, hubDir, { limit = 3, pack = null, tag = null } = {}) {
  const terms = tokenizeQuery(query)
  if (terms.length === 0) return []
  const scored = []
  for (const meta of Object.values(registry.skills || {})) {
    if (meta.enabled === false) continue
    if (pack && meta.packId !== pack && meta.repo !== pack) continue
    if (tag && !(meta.tags || []).some((t) => t.toLowerCase() === String(tag).toLowerCase())) continue
    let cardText = ''
    try {
      cardText = fs.readFileSync(path.join(hubDir, meta.cardRelPath), 'utf8').toLowerCase()
    } catch {
      cardText = `${meta.name} ${meta.description} ${(meta.tags || []).join(' ')}`.toLowerCase()
    }
    let hits = 0
    for (const term of terms) {
      if (cardText.includes(term)) hits += term.length >= 4 ? 2 : 1
    }
    if (hits > 0) {
      scored.push({
        skillId: meta.skillId,
        name: meta.name,
        packId: meta.packId,
        repo: meta.repo,
        description: meta.description,
        tags: meta.tags || [],
        score: Number((hits / (terms.length * 1.5)).toFixed(4)),
        matchedHeading: meta.name,
        matchedPath: meta.cardRelPath,
        snippet: (meta.description || '').slice(0, 220),
        skillPath: path.join(hubDir, meta.skillRelPath),
        extraFiles: meta.extraFiles || [],
        source: 'local-fts-fallback'
      })
    }
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, limit)
}

function normalizeQueryForMemfwNotes(rawQuery) {
  const clean = String(rawQuery || '').trim()
  if (!clean) return ''
  // Segment unspaced Chinese clauses around common particles & known domain words so FTS5 trigram
  // scores individual semantic terms instead of demanding one verbatim 10-character sentence.
  const CJK_STOP_SPLIT = /[，。！？、；：（）()【】\[\]"'把的了在给做很太让和与及或再更都也]/g
  const DOMAIN_TERMS = [
    '苹果设计', '苹果审美', '苹果级', '流体动效', '弹簧物理', '磨砂玻璃',
    '按钮点击', '按钮手感', '点击手感', '按钮按压', '悬停状态', '弹窗缩放', '缩放原点', '边框阴影', '微交互', '界面打磨',
    '极端数据', '边界数据', '破坏测试', '长名字', '长标题', '撑破布局', '布局错乱', '空态', '压测',
    '布局抖动', '页面抖动', '加载抖动', '页面跳动', '骨架屏',
    '动画掉帧', '动画性能', '渲染卡顿', '掉帧', '卡顿',
    '删除动画', '多余动画', '精简动效', '零动画',
    '动画打断', '中途打断', '连续点击',
    '动画编排', '动效编排', '动画审查', '动效审查', '动画术语',
    '手势拖拽', '底部抽屉', '沉淀审美', '设计规范', '方案对比', '组件库选型', '移动端'
  ]
  let segmented = clean.replace(CJK_STOP_SPLIT, ' ')
  for (const term of DOMAIN_TERMS) {
    if (segmented.includes(term)) {
      segmented = segmented.split(term).join(` ${term} `)
    }
  }
  return segmented.replace(/\s+/g, ' ').trim()
}

/**
 * Recall the top distinct skills matching `query` via `memfw notes search`
 * (gracefully falling back to local lexical search only when `memfw` CLI is absent).
 */
export async function recallSkillHub({
  query,
  limit = 3,
  pack = null,
  tag = null,
  hubDir = DEFAULT_SKILL_HUB_DIR,
  memfwBin = undefined,
  embeddingEndpoint = '',
  embeddingModel = '',
  rerankEndpoint = '',
  rerankModel = '',
  minQueryCoverage = null,
  onSecurityAudit = null,
  execFileFn = execFileAsync
} = {}) {
  const t0 = Date.now()
  const cleanQuery = String(query || '').trim()
  const searchQuery = normalizeQueryForMemfwNotes(cleanQuery) || cleanQuery
  const registry = loadSkillHubRegistry(hubDir)
  const totalSkills = Object.keys(registry.skills || {}).length
  if (!cleanQuery || totalSkills === 0) {
    return {
      ok: true,
      query: cleanQuery,
      engine: 'empty',
      degraded: false,
      totalSkills,
      latencyMs: 0,
      skills: [],
      blockedSkills: [],
      securityAuditEvents: []
    }
  }

  const bin = resolveMemfwBinary(memfwBin)
  const dbPath = path.join(hubDir, 'skill-hub.sqlite')
  if (bin && fs.existsSync(dbPath)) {
    const emb = resolveEmbeddingFlags({ embeddingEndpoint, embeddingModel, rerankEndpoint, rerankModel })
    const rawLimit = Math.min(40, Math.max(12, Number(limit || 3) * 6))
    const args = ['notes', 'search', '--db', dbPath, '--mode', 'hybrid', '--limit', String(rawLimit)]
    if (tag) args.push('--tag', String(tag))
    if (minQueryCoverage !== null && Number.isFinite(Number(minQueryCoverage))) {
      args.push('--min-query-coverage', String(minQueryCoverage))
    }
    if (emb.endpoint) {
      args.push('--endpoint', emb.endpoint)
      if (emb.model) args.push('--model', emb.model)
    }
    if (emb.rerankEndpoint) {
      args.push('--rerank-endpoint', emb.rerankEndpoint)
      if (emb.rerankModel) args.push('--rerank-model', emb.rerankModel)
    }
    args.push(searchQuery)
    try {
      const { stdout } = await execFileFn(bin, args, { timeout: 15000, maxBuffer: 4 * 1024 * 1024 })
      const parsed = extractJsonFromMixedStdout(stdout)
      if (parsed && Array.isArray(parsed.results)) {
        const bySkill = new Map()
        for (const row of parsed.results) {
          const sid = mapNotePathToSkillId(row?.path, registry)
          if (!sid) continue
          const meta = registry.skills[sid]
          if (!meta || meta.enabled === false) continue
          if (pack && meta.packId !== pack && meta.repo !== pack) continue
          const score = Number(row?.score || 0)
          const isCard = String(row?.path || '').startsWith('cards/')
          // Slight tie-breaker for curated bilingual card match when scores are identical
          const effectiveScore = score + (isCard ? 0.00001 : 0)
          const prev = bySkill.get(sid)
          if (!prev || effectiveScore > prev._effectiveScore) {
            bySkill.set(sid, {
              _effectiveScore: effectiveScore,
              skillId: meta.skillId,
              name: meta.name,
              packId: meta.packId,
              repo: meta.repo,
              commit: meta.commit || '',
              description: meta.description || '',
              tags: meta.tags || [],
              score: Number(score.toFixed(6)),
              rank: Number(row?.rank || 0),
              matchedHeading: String(row?.heading || meta.name),
              matchedPath: String(row?.path || meta.skillRelPath),
              snippet: String(row?.content || meta.description || '').replace(/\s+/g, ' ').trim().slice(0, 240),
              skillPath: path.join(hubDir, meta.skillRelPath),
              extraFiles: meta.extraFiles || [],
              source: String(row?.source || 'fts')
            })
          }
        }
        const rankedCandidates = Array.from(bySkill.values())
          .sort((a, b) => b._effectiveScore - a._effectiveScore)
          .map(({ _effectiveScore, ...rest }) => rest)
        const audited = auditRecalledSkills(rankedCandidates, limit, onSecurityAudit)
        return {
          ok: true,
          query: cleanQuery,
          normalizedQuery: searchQuery,
          engine: 'memfw-notes',
          mode: parsed.mode || 'hybrid',
          degraded: Boolean(parsed.degraded),
          abstained: Boolean(parsed.abstained),
          totalSkills,
          latencyMs: Date.now() - t0,
          skills: audited.skills,
          blockedSkills: audited.blockedSkills,
          securityAuditEvents: audited.securityAuditEvents
        }
      }
    } catch {
      // fall through cleanly to local fallback
    }
  }

  const rawFallback = localLexicalRecall(cleanQuery, registry, hubDir, {
    limit: Math.max(Number(limit || 3) * 3, 6),
    pack,
    tag
  })
  const auditedFallback = auditRecalledSkills(rawFallback, limit, onSecurityAudit)
  return {
    ok: true,
    query: cleanQuery,
    engine: 'local-fts-fallback',
    mode: 'fts',
    degraded: true,
    abstained: false,
    totalSkills,
    latencyMs: Date.now() - t0,
    skills: auditedFallback.skills,
    blockedSkills: auditedFallback.blockedSkills,
    securityAuditEvents: auditedFallback.securityAuditEvents
  }
}

export function getSkillHubStatus({ hubDir = DEFAULT_SKILL_HUB_DIR, memfwBin = undefined } = {}) {
  const registry = loadSkillHubRegistry(hubDir)
  const dbPath = path.join(hubDir, 'skill-hub.sqlite')
  let dbBytes = 0
  let dbMtimeMs = null
  try {
    const st = fs.statSync(dbPath)
    dbBytes = st.size
    dbMtimeMs = st.mtimeMs
  } catch {
    // not indexed yet
  }
  const bin = resolveMemfwBinary(memfwBin)
  return {
    ok: true,
    hubDir,
    dbPath,
    dbExists: dbBytes > 0,
    dbBytes,
    dbMtimeMs,
    memfwAvailable: Boolean(bin),
    memfwBin: bin,
    packCount: Object.keys(registry.packs || {}).length,
    skillCount: Object.keys(registry.skills || {}).length,
    packs: Object.values(registry.packs || {}),
    updatedAt: registry.updatedAt || null
  }
}

/**
 * Build a compact, high-precision on-demand skill injection block for Conductor Super-Agent
 * Worker dispatches. Returns empty when no relevant skills match (zero noise for backend jobs).
 */
export async function buildSkillHubDispatchContext({
  query = '',
  goal = '',
  title = '',
  hubDir = DEFAULT_SKILL_HUB_DIR,
  memfwBin = undefined,
  limit = 2,
  maxCharsPerSkill = 2600,
  requireDomainSignal = true,
  onSecurityAudit = null,
  execFileFn = execFileAsync
} = {}) {
  const explicitQuery = String(query || '').trim()
  const cleanTitle = String(title || '').trim()
  const cleanGoal = String(goal || '').trim()
  const queryText = (explicitQuery || [cleanTitle, cleanGoal].filter(Boolean).join(' ')).slice(0, 320)
  if (!queryText) {
    return {
      ok: true,
      matched: [],
      promptBlock: '',
      engine: 'skipped',
      latencyMs: 0,
      blockedSkills: [],
      securityAuditEvents: []
    }
  }
  const registry = loadSkillHubRegistry(hubDir)
  if (Object.keys(registry.skills || {}).length === 0) {
    return {
      ok: true,
      matched: [],
      promptBlock: '',
      engine: 'empty',
      latencyMs: 0,
      blockedSkills: [],
      securityAuditEvents: []
    }
  }
  const gate = evaluateSkillDispatchDomainGate({
    explicitQuery,
    cleanGoal,
    cleanTitle,
    queryText,
    requireDomainSignal
  })
  if (gate.skipOffDomain) {
    return {
      ok: true,
      matched: [],
      promptBlock: '',
      engine: 'skipped_off_domain',
      latencyMs: 0,
      blockedSkills: [],
      securityAuditEvents: []
    }
  }

  const recalled = await recallSkillHub({
    query: queryText,
    limit,
    hubDir,
    memfwBin,
    onSecurityAudit,
    execFileFn
  })

  return materializeSkillDispatchContext({
    recalled,
    limit,
    hubDir,
    maxCharsPerSkill,
    enforceDomain: gate.enforceDomain,
    uiDomainMatched: gate.uiDomainMatched,
    onSecurityAudit
  })
}

/* ============================================================================
   Skill Lifecycle Engine (v9.3): Create · Learn · Update · Toggle · Remove
   All authored/learned skills live in `<hubDir>/packs/local/<name>/SKILL.md`
   and are immediately indexed by `memfw notes` for on-demand recall.
   ============================================================================ */

/**
 * Author a brand-new local skill in Skill Hub (`packs/local/<name>/SKILL.md`) and index via `memfw notes`.
 */
export async function createLocalSkill({
  name,
  description = '',
  content = '',
  tags = [],
  overwrite = false,
  hubDir = DEFAULT_SKILL_HUB_DIR,
  memfwBin = undefined,
  execFileFn = execFileAsync
} = {}) {
  const slug = normalizeLocalSkillSlug(name)
  const skillId = `${LOCAL_PACK_ID}/${slug}`
  const existing = loadSkillHubRegistry(hubDir).skills?.[skillId]
  if (existing && !overwrite) {
    return { ok: false, error: `Skill ${skillId} already exists (pass overwrite: true or use update/learn).` }
  }
  const cleanBody = String(content || '').trim()
  if (!cleanBody) {
    return { ok: false, error: 'Skill content cannot be empty.' }
  }
  const written = writeLocalSkillAndCard({
    hubDir,
    slug,
    description,
    body: cleanBody,
    tags,
    origin: 'local-created',
    enabled: true
  })
  const indexResult = await indexSkillHubWithMemfw({ hubDir, memfwBin, execFileFn })
  return {
    ok: true,
    action: existing ? 'overwritten' : 'created',
    skillId: written.skillId,
    skillPath: written.skillPath,
    meta: written.meta,
    indexResult
  }
}

/**
 * Distill learned lessons or Harness² evidence-backed experience triplets (`cue + lesson + evidence`)
 * from a completed run, bugfix, or user correction into a durable Skill Hub skill.
 * Idempotent: deduplicates identical lessons/triplets and appends a dated section instead of overwriting.
 */
export async function learnLocalSkill({
  name,
  description = '',
  content = '',
  lessons = [],
  cue = '',
  lesson = '',
  evidence = '',
  experiences = [],
  requireEvidence = false,
  tags = [],
  source = '',
  hubDir = DEFAULT_SKILL_HUB_DIR,
  memfwBin = undefined,
  execFileFn = execFileAsync
} = {}) {
  const slug = normalizeLocalSkillSlug(name)
  const skillId = `${LOCAL_PACK_ID}/${slug}`
  const reg = loadSkillHubRegistry(hubDir)
  const existing = reg.skills?.[skillId] || null

  const candidateExperiences = []
  if (Array.isArray(experiences) && experiences.length > 0) {
    for (const item of experiences) candidateExperiences.push(item)
  }
  if (cue || lesson || evidence) {
    candidateExperiences.push({ cue, lesson, evidence })
  }

  const validExperiences = []
  for (const cand of candidateExperiences) {
    const checked = validateExperienceTriplet(cand)
    if (!checked.ok) {
      return {
        ok: false,
        error: `Experience triplet missing required field(s): ${checked.missing.join(', ')}. Every evidence-backed experience requires non-empty cue, lesson, and evidence.`
      }
    }
    validExperiences.push(checked.value)
  }

  if (requireEvidence && validExperiences.length === 0) {
    return {
      ok: false,
      error: 'requireEvidence is enabled: provide non-empty cue, lesson, and evidence (Harness² experience triplet).'
    }
  }

  const lessonList = (Array.isArray(lessons) ? lessons : [])
    .map((l) => String(l || '').trim())
    .filter(Boolean)
  const rawContent = String(content || '').trim()
  if (!rawContent && lessonList.length === 0 && validExperiences.length === 0) {
    return { ok: false, error: 'Provide either `cue/lesson/evidence`, `content`, or non-empty `lessons` to learn a skill.' }
  }

  let prevBody = ''
  let prevFmDesc = ''
  if (existing) {
    let prevRaw = ''
    try {
      prevRaw = fs.readFileSync(path.join(hubDir, existing.skillRelPath), 'utf8')
    } catch {
      prevRaw = ''
    }
    const prevFm = parseSkillFrontmatter(prevRaw)
    prevFmDesc = prevFm.description || ''
    prevBody = (prevFm.body || prevRaw || '').trim()
  }
  const prevNorm = normalizeTextForDedup(prevBody)

  // Deduplicate structured experience triplets & plain lessons idempotently
  const freshExperiences = validExperiences.filter((exp) => {
    if (!prevNorm) return true
    const cueHit = prevNorm.includes(normalizeTextForDedup(exp.cue))
    const lessonHit = prevNorm.includes(normalizeTextForDedup(exp.lesson))
    return !(cueHit && lessonHit)
  })
  const freshLessons = lessonList.filter((l) => {
    if (!prevNorm) return true
    return !prevNorm.includes(normalizeTextForDedup(l.replace(/^[-*]\s*/, '')))
  })
  const freshRawContent =
    rawContent && (!prevNorm || !prevNorm.includes(normalizeTextForDedup(rawContent))) ? rawContent : ''

  const skippedDuplicates =
    validExperiences.length -
    freshExperiences.length +
    (lessonList.length - freshLessons.length) +
    (rawContent && !freshRawContent ? 1 : 0)

  if (existing && freshExperiences.length === 0 && freshLessons.length === 0 && !freshRawContent) {
    return {
      ok: true,
      action: 'deduped',
      skippedDuplicates,
      skillId,
      skillPath: path.join(hubDir, existing.skillRelPath),
      meta: existing
    }
  }

  const today = new Date().toISOString().slice(0, 10)
  const learnedBlock = [
    freshExperiences.length > 0 ? freshExperiences.map(formatExperienceBlock).join('\n\n') : null,
    freshRawContent || null,
    freshLessons.length > 0 ? freshLessons.map((l) => `- ${l.replace(/^[-*]\s*/, '')}`).join('\n') : null,
    source ? `_Source: ${String(source).trim().slice(0, 180)}_` : null
  ]
    .filter(Boolean)
    .join('\n\n')

  let finalBody = ''
  let finalDesc = String(description || '').trim()
  let mergedTags = normalizeSkillTags(tags)
  const headingKind = freshExperiences.length > 0 ? 'Learned Experience' : 'Learned Update'

  if (existing) {
    finalDesc = finalDesc || existing.description || prevFmDesc || `Learned skill ${slug}`
    mergedTags = Array.from(
      new Set([
        ...(existing.tags || []),
        ...mergedTags,
        'learned',
        ...(freshExperiences.length > 0 ? ['evidence-backed'] : [])
      ])
    )
    finalBody = `${prevBody}\n\n## ${headingKind} (${today})\n\n${learnedBlock}`
  } else {
    finalDesc =
      finalDesc ||
      (freshExperiences.length > 0
        ? freshExperiences[0].cue.slice(0, 120)
        : `Learned operational skill for ${slug}`)
    mergedTags = Array.from(
      new Set([...mergedTags, 'learned', ...(freshExperiences.length > 0 ? ['evidence-backed'] : [])])
    )
    const initHeading = freshExperiences.length > 0 ? `Learned Experience (${today})` : `Learned Rules (${today})`
    finalBody = `# ${slug}\n\n## ${initHeading}\n\n${learnedBlock}`
  }

  const nextExpCount = Number(existing?.experienceCount || 0) + freshExperiences.length
  const nextEvidenceAt = freshExperiences.length > 0 ? new Date().toISOString() : existing?.lastEvidenceAt || null

  const written = writeLocalSkillAndCard({
    hubDir,
    slug,
    description: finalDesc,
    body: finalBody,
    tags: mergedTags,
    origin: 'local-learned',
    enabled: existing ? existing.enabled !== false : true,
    experienceCount: nextExpCount,
    lastEvidenceAt: nextEvidenceAt
  })
  const indexResult = await indexSkillHubWithMemfw({ hubDir, memfwBin, execFileFn })
  return {
    ok: true,
    action: existing ? 'appended' : 'learned',
    addedExperiences: freshExperiences.length,
    skippedDuplicates,
    skillId: written.skillId,
    skillPath: written.skillPath,
    meta: written.meta,
    indexResult
  }
}

/**
 * Update a local skill's content/description/tags or toggle `enabled` on any skill (local or external pack).
 */
export async function updateSkillHubEntry({
  skillId,
  description = undefined,
  content = undefined,
  tags = undefined,
  append = false,
  enabled = undefined,
  hubDir = DEFAULT_SKILL_HUB_DIR,
  memfwBin = undefined,
  execFileFn = execFileAsync
} = {}) {
  const registry = loadSkillHubRegistry(hubDir)
  const { meta, error } = resolveRegistrySkill(registry, skillId)
  if (!meta) return { ok: false, error }

  const wantsContentEdit = description !== undefined || content !== undefined || tags !== undefined
  if (wantsContentEdit && meta.packId !== LOCAL_PACK_ID) {
    return {
      ok: false,
      error: `Cannot edit cloned pack skill "${meta.skillId}" in place; only toggle enabled/disabled or create a local override.`
    }
  }

  if (wantsContentEdit) {
    let prevRaw = ''
    try {
      prevRaw = fs.readFileSync(path.join(hubDir, meta.skillRelPath), 'utf8')
    } catch {
      prevRaw = ''
    }
    const prevFm = parseSkillFrontmatter(prevRaw)
    const nextDesc = description !== undefined ? String(description).trim() : meta.description
    const nextTags = tags !== undefined ? normalizeSkillTags(tags) : meta.tags || []
    let nextBody = prevFm.body || prevRaw
    if (content !== undefined) {
      const incoming = String(content).trim()
      nextBody = append && nextBody.trim() ? `${nextBody.trim()}\n\n${incoming}` : incoming
    }
    const written = writeLocalSkillAndCard({
      hubDir,
      slug: meta.name,
      description: nextDesc,
      body: nextBody,
      tags: nextTags,
      origin: meta.origin || 'local-created',
      enabled: enabled !== undefined ? Boolean(enabled) : meta.enabled !== false
    })
    const indexResult = await indexSkillHubWithMemfw({ hubDir, memfwBin, execFileFn })
    return { ok: true, action: 'updated', skillId: written.skillId, meta: written.meta, indexResult }
  }

  if (enabled !== undefined) {
    const nowIso = new Date().toISOString()
    registry.skills[meta.skillId] = { ...meta, enabled: Boolean(enabled), updatedAt: nowIso }
    registry.updatedAt = nowIso
    writeJsonAtomicPrivate(path.join(hubDir, 'registry.json'), registry)
    return {
      ok: true,
      action: enabled ? 'enabled' : 'disabled',
      skillId: meta.skillId,
      meta: registry.skills[meta.skillId]
    }
  }

  return { ok: false, error: 'No update fields provided (expected content, description, tags, or enabled).' }
}

/**
 * Safely remove a local skill (`local/<name>`) or an entire installed pack (`<packId>`).
 */
export async function removeSkillHubEntry({
  target,
  hubDir = DEFAULT_SKILL_HUB_DIR,
  memfwBin = undefined,
  execFileFn = execFileAsync
} = {}) {
  const cleanTarget = String(target || '').trim()
  if (!cleanTarget || cleanTarget.includes('..')) {
    return { ok: false, error: `Invalid target: ${target}` }
  }
  const registry = loadSkillHubRegistry(hubDir)
  const packsRoot = path.resolve(hubDir, 'packs')
  const cardsRoot = path.resolve(hubDir, 'cards')
  const nowIso = new Date().toISOString()

  const safeRm = (relPath, allowedRoot) => {
    if (!relPath) return
    const abs = path.resolve(hubDir, relPath)
    if (abs !== allowedRoot && abs.startsWith(`${allowedRoot}${path.sep}`)) {
      fs.rmSync(abs, { recursive: true, force: true })
    }
  }

  // Case 1: Remove an entire pack by packId or repo slug
  const packHit = Object.values(registry.packs || {}).find(
    (p) => p.packId.toLowerCase() === cleanTarget.toLowerCase() || String(p.repo || '').toLowerCase() === cleanTarget.toLowerCase()
  )
  if (packHit && packHit.packId !== LOCAL_PACK_ID) {
    const removedSkillIds = []
    for (const [sid, meta] of Object.entries(registry.skills || {})) {
      if (meta.packId !== packHit.packId) continue
      safeRm(meta.cardRelPath, cardsRoot)
      delete registry.skills[sid]
      removedSkillIds.push(sid)
    }
    safeRm(`packs/${packHit.packId}`, packsRoot)
    delete registry.packs[packHit.packId]
    registry.updatedAt = nowIso
    writeJsonAtomicPrivate(path.join(hubDir, 'registry.json'), registry)
    const indexResult = await indexSkillHubWithMemfw({ hubDir, memfwBin, execFileFn })
    return { ok: true, kind: 'pack', packId: packHit.packId, removedSkillIds, indexResult }
  }

  // Case 2: Remove a single local skill
  const { meta, error } = resolveRegistrySkill(registry, cleanTarget)
  if (!meta) return { ok: false, error }
  if (meta.packId !== LOCAL_PACK_ID) {
    return {
      ok: false,
      error: `Skill "${meta.skillId}" belongs to external pack "${meta.packId}". Remove the whole pack ("${meta.packId}") or disable this skill instead.`
    }
  }
  safeRm(meta.relDir, packsRoot)
  safeRm(meta.cardRelPath, cardsRoot)
  delete registry.skills[meta.skillId]
  refreshLocalPackSummary(registry, nowIso)
  writeJsonAtomicPrivate(path.join(hubDir, 'registry.json'), registry)
  const indexResult = await indexSkillHubWithMemfw({ hubDir, memfwBin, execFileFn })
  return { ok: true, kind: 'skill', removedSkillId: meta.skillId, indexResult }
}

/**
 * List all Skill Hub skills & packs with enabled/local status.
 */
export function listSkillHubSkills({ hubDir = DEFAULT_SKILL_HUB_DIR, includeDisabled = true } = {}) {
  const registry = loadSkillHubRegistry(hubDir)
  const all = Object.values(registry.skills || {}).sort((a, b) => a.skillId.localeCompare(b.skillId))
  const skills = includeDisabled ? all : all.filter((s) => s.enabled !== false)
  const enabledCount = all.filter((s) => s.enabled !== false).length
  return {
    ok: true,
    total: all.length,
    enabledCount,
    disabledCount: all.length - enabledCount,
    packs: Object.values(registry.packs || {}),
    skills: skills.map((s) => ({
      skillId: s.skillId,
      name: s.name,
      packId: s.packId,
      repo: s.repo,
      isLocal: s.packId === LOCAL_PACK_ID,
      enabled: s.enabled !== false,
      origin: s.origin || (s.packId === LOCAL_PACK_ID ? 'local' : 'external'),
      description: s.description || '',
      tags: s.tags || [],
      experienceCount: Number(s.experienceCount || 0),
      lastEvidenceAt: s.lastEvidenceAt || null,
      updatedAt: s.updatedAt || null
    }))
  }
}
