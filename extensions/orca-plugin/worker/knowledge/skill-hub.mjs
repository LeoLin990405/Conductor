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
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import {
  sanitizeFindingsForAudit,
  sanitizeSecurityAuditEvent,
  scanSkillContent
} from './security-guard.mjs'

const execFileAsync = promisify(execFile)

export const DEFAULT_SKILL_HUB_DIR = path.join(os.homedir(), '.conductor', 'skill-hub')
const DEFAULT_MEMFW_CANDIDATES = [
  path.join(os.homedir(), '.local', 'bin', 'memfw'),
  '/opt/homebrew/bin/memfw',
  '/usr/local/bin/memfw',
  'memfw'
]

const MAX_COPIED_FILE_BYTES = 512 * 1024
const ALLOWED_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const ALLOWED_SKILL_ID_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?$/

/**
 * Curated Chinese + English domain trigger aliases so Chinese user queries
 * ("按钮点击手感", "弹窗缩放动画", "长名字撑破布局", "页面抖动") accurately recall
 * English-authored skills even under pure FTS/trigram offline mode.
 */
const BILINGUAL_TRIGGERS = [
  {
    matchName: /^emil-design-eng$/i,
    matchFallback: /(emil-design-eng|design[-_ ]?eng|micro[- ]?interaction)/i,
    tags: ['frontend', 'design-engineering', 'ui-polish'],
    zh: '前端设计 微交互 界面打磨 审美优化 按钮点击 按钮手感 点击手感 按钮按压 悬停状态 弹窗缩放 缩放原点 边框阴影 过渡曲线 苹果级审美 交互细节 UI精修'
  },
  {
    matchName: /^apple-design$/i,
    matchFallback: /(apple-design|wwdc)/i,
    tags: ['frontend', 'apple-design', 'motion'],
    zh: '苹果设计 苹果级 苹果审美 流体 弹簧 物理 阻尼 惯性 半透明 材质 磨砂 字体 光学排版 间距 克制 空间一致性'
  },
  {
    matchName: /^animate$/i,
    matchFallback: /^animate$/i,
    tags: ['frontend', 'animation', 'motion'],
    zh: '动画 动效 缓动曲线 ease-out 过渡 时长 进场动画 退场动画 弹窗动画 抽屉动画 卡片过渡 添加动画'
  },
  {
    matchName: /^(review-animations|improve-animations|find-animation-opportunities)$/i,
    matchFallback: /(review-animations|improve-animations|find-animation)/i,
    tags: ['frontend', 'animation', 'review'],
    zh: '动画审查 动效审查 动效优化 动画体检 动效改进 审查动画 哪里该加动画'
  },
  {
    matchName: /^choreograph$/i,
    matchFallback: /choreograph/i,
    tags: ['frontend', 'animation', 'choreography'],
    zh: '动画编排 动效编排 多元素联动 错峰 交错 序列动画 主次节奏'
  },
  {
    matchName: /^animation-vocabulary$/i,
    matchFallback: /animation-vocabulary/i,
    tags: ['frontend', 'animation', 'glossary'],
    zh: '动画术语 动效词典 动效叫什么 专业术语 怎么描述动效'
  },
  {
    matchName: /^remove-animations$/i,
    matchFallback: /remove-animations/i,
    tags: ['frontend', 'animation', 'restraint'],
    zh: '删除动画 删掉多余动画 精简动效 去掉花哨动画 快捷键零动画 减少延迟 去除动画 过度动效'
  },
  {
    matchName: /^animation-performance$/i,
    matchFallback: /(animation-performance|drop frames|60fps)/i,
    tags: ['frontend', 'performance', 'animation'],
    zh: '动画掉帧 卡顿 动画性能 渲染卡顿 GPU 合成层 transform opacity 帧率 掉帧优化 丝滑'
  },
  {
    matchName: /^break-ui$/i,
    matchFallback: /(break-ui|worst[- ]?case)/i,
    tags: ['frontend', 'qa', 'layout', 'edge-cases'],
    zh: 'UI破坏测试 破坏测试 极端数据 边界数据 长名字 长标题 卡片 撑破 溢出 截断 空态 列表为空 大数字 单字名字 布局错乱 压测'
  },
  {
    matchName: /^fix-layout-shift$/i,
    matchFallback: /(fix-layout-shift|layout[- ]?shift|\bcls\b)/i,
    tags: ['frontend', 'performance', 'layout'],
    zh: '布局抖动 页面抖动 页面跳动 加载抖动 CLS 闪烁 高度塌陷 移位 骨架屏 排版抖动'
  },
  {
    matchName: /^interrupt-ui$/i,
    matchFallback: /(interrupt-ui|interruptible)/i,
    tags: ['frontend', 'interaction', 'animation'],
    zh: '动画打断 中途打断 连续点击 竞态跳变 状态闪烁 可打断交互 快速切换'
  },
  {
    matchName: /^gestures$/i,
    matchFallback: /(gestures|drag|swipe)/i,
    tags: ['frontend', 'gestures', 'interaction'],
    zh: '手势 拖拽 滑动 抽屉 底部面板 跟手 惯性释放 阻尼回弹'
  },
  {
    matchName: /^learn-taste$/i,
    matchFallback: /learn-taste/i,
    tags: ['frontend', 'design-system', 'memory'],
    zh: '沉淀审美 设计规范 DESIGN.md 经验总结 设计规则 复盘审美 避免重复踩坑'
  },
  {
    matchName: /^prototype$/i,
    matchFallback: /^prototype$/i,
    tags: ['frontend', 'prototyping', 'ui-design'],
    zh: '原型 多方案对比 方案切换器 UI草图 组件变体 交互原型'
  },
  {
    matchName: /^(pick-ui-library|ui-research|ask-sonner|ask-emil)$/i,
    matchFallback: /(pick-ui-library|ui-research|ask-sonner|ask-emil)/i,
    tags: ['frontend', 'library', 'research'],
    zh: '组件库选型 UI库选择 竞品调研 Toast 提示弹窗 轮子选型 Radix BaseUI Sonner 技能推荐'
  },
  {
    matchName: /^(mobile-native|animate-expo|write-swift)$/i,
    matchFallback: /(mobile-native|animate-expo|write-swift)/i,
    tags: ['mobile', 'ios', 'native'],
    zh: '移动端 手机端 原生手感 H5适配 100vh 安全区 触控延迟 React Native Expo SwiftUI'
  }
]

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

function writeJsonAtomicPrivate(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  fs.chmodSync(tmp, 0o600)
  fs.renameSync(tmp, filePath)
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

export function parseSkillFrontmatter(markdown) {
  const text = String(markdown || '')
  const out = { name: '', description: '', tags: [], body: text }
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!fm) return out
  const yamlBlock = fm[1]
  out.body = fm[2] || ''
  const nameM = yamlBlock.match(/^name:\s*['"]?([^\r\n'"]+)['"]?\s*$/m)
  if (nameM) out.name = nameM[1].trim()
  const descM = yamlBlock.match(/^description:\s*['"]?([^\r\n]+)['"]?\s*$/m)
  if (descM) out.description = descM[1].trim().replace(/^['"]|['"]$/g, '')
  const tagsM = yamlBlock.match(/^tags:\s*\[([^\]]*)\]\s*$/m)
  if (tagsM) {
    out.tags = tagsM[1]
      .split(',')
      .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean)
  }
  return out
}

function extractHeadings(markdown, limit = 16) {
  const lines = String(markdown || '').split(/\r?\n/)
  const out = []
  let inCode = false
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inCode = !inCode
      continue
    }
    if (inCode) continue
    const m = line.match(/^#{1,3}\s+(.+)$/)
    if (m) {
      out.push(m[1].trim())
      if (out.length >= limit) break
    }
  }
  return out
}

function deriveBilingualEnrichment(skillName, description, bodySample) {
  const tags = new Set()
  const zhChunks = []
  // 1. Strict match on skillName first so cross-references in descriptions never contaminate cards
  for (const rule of BILINGUAL_TRIGGERS) {
    if (rule.matchName?.test(skillName)) {
      for (const t of rule.tags) tags.add(t)
      zhChunks.push(rule.zh)
    }
  }
  // 2. Fallback to description only if no skillName rule matched
  if (zhChunks.length === 0) {
    const descOnly = `${skillName} ${description}`.slice(0, 400)
    for (const rule of BILINGUAL_TRIGGERS) {
      if (rule.matchFallback?.test(descOnly)) {
        for (const t of rule.tags) tags.add(t)
        zhChunks.push(rule.zh)
      }
    }
  }
  if (tags.size === 0) tags.add('skill')
  return {
    tags: Array.from(tags),
    zhKeywords: zhChunks.join(' ')
  }
}

export function renderBilingualSkillCard({
  skillId,
  packId,
  repo,
  commit,
  skillName,
  description,
  body,
  sourceRelPath,
  extraFiles = []
}) {
  const headings = extractHeadings(body, 14)
  const enrich = deriveBilingualEnrichment(skillName, description, body)
  const allTags = Array.from(new Set([...enrich.tags, packId.split('__')[0]]))
  const excerpt = String(body || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 520)

  return [
    '---',
    `title: "${skillName.replace(/"/g, '\\"')}"`,
    `skill_id: "${skillId}"`,
    `pack: "${packId}"`,
    `repo: "${repo}"`,
    `commit: "${commit || ''}"`,
    `source_path: "${sourceRelPath}"`,
    'privacy: public',
    `tags: [${allTags.map((t) => `"${t}"`).join(', ')}]`,
    '---',
    '',
    `# ${skillName} (${skillId})`,
    '',
    description || `Skill from ${repo}.`,
    '',
    enrich.zhKeywords ? `## 中文触发词 / Bilingual Triggers\n\n${enrich.zhKeywords}\n` : '',
    headings.length > 0 ? `## Key Sections\n\n${headings.map((h) => `- ${h}`).join('\n')}\n` : '',
    extraFiles.length > 0 ? `## Reference Files\n\n${extraFiles.map((f) => `- ${f}`).join('\n')}\n` : '',
    excerpt ? `## Summary Excerpt\n\n${excerpt}\n` : ''
  ]
    .filter(Boolean)
    .join('\n')
}

export function loadSkillHubRegistry(hubDir = DEFAULT_SKILL_HUB_DIR) {
  const regPath = path.join(hubDir, 'registry.json')
  try {
    if (!fs.existsSync(regPath)) {
      return { version: 1, updatedAt: null, packs: {}, skills: {} }
    }
    const parsed = JSON.parse(fs.readFileSync(regPath, 'utf8'))
    return {
      version: Number(parsed?.version || 1),
      updatedAt: parsed?.updatedAt || null,
      packs: parsed?.packs && typeof parsed.packs === 'object' ? parsed.packs : {},
      skills: parsed?.skills && typeof parsed.skills === 'object' ? parsed.skills : {}
    }
  } catch {
    return { version: 1, updatedAt: null, packs: {}, skills: {} }
  }
}

function copySafeSkillFiles(srcDir, dstDir, relPrefix = '') {
  const copied = []
  fs.mkdirSync(dstDir, { recursive: true })
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const srcPath = path.join(srcDir, entry.name)
    const dstPath = path.join(dstDir, entry.name)
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
    let st
    try {
      st = fs.lstatSync(srcPath)
    } catch {
      continue
    }
    if (st.isSymbolicLink()) continue
    if (st.isDirectory()) {
      copied.push(...copySafeSkillFiles(srcPath, dstPath, rel))
      continue
    }
    if (!st.isFile() || st.size > MAX_COPIED_FILE_BYTES) continue
    if (!/\.(?:md|txt|json|ya?ml)$/i.test(entry.name)) continue
    fs.copyFileSync(srcPath, dstPath)
    copied.push(rel)
  }
  return copied
}

function discoverSkillsInRepoDir(repoDir) {
  const found = []
  const skillsRoot = path.join(repoDir, 'skills')
  if (fs.existsSync(skillsRoot) && fs.statSync(skillsRoot).isDirectory()) {
    for (const entry of fs.readdirSync(skillsRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const candidate = path.join(skillsRoot, entry.name, 'SKILL.md')
      if (fs.existsSync(candidate) && fs.lstatSync(candidate).isFile()) {
        found.push({ skillName: entry.name, dir: path.join(skillsRoot, entry.name), skillFile: candidate })
      }
    }
  }
  if (found.length === 0) {
    const rootSkill = path.join(repoDir, 'SKILL.md')
    if (fs.existsSync(rootSkill) && fs.lstatSync(rootSkill).isFile()) {
      found.push({ skillName: path.basename(repoDir), dir: repoDir, skillFile: rootSkill })
    }
  }
  return found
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

function makeSkillBlockedAuditEvent(skill, scan) {
  return sanitizeSecurityAuditEvent({
    type: 'security.skill_blocked',
    timestamp: new Date().toISOString(),
    skillId: skill.skillId,
    skillName: skill.name,
    repo: skill.repo || '',
    verdict: scan.verdict,
    riskScore: scan.riskScore,
    findings: scan.findings,
    blocked: true,
    bypassed: false,
    injected: false
  })
}

function readCandidateSkillTextForScan(skill) {
  if (skill?.skillPath) {
    try {
      const st = fs.lstatSync(skill.skillPath)
      if (!st.isSymbolicLink() && st.isFile() && st.size <= MAX_COPIED_FILE_BYTES) {
        return fs.readFileSync(skill.skillPath, 'utf8')
      }
    } catch {
      // fall back to metadata snippet
    }
  }
  return [skill?.description || '', skill?.snippet || ''].filter(Boolean).join('\n')
}

function auditRecalledSkills(candidates, limit, onSecurityAudit = null) {
  const maxItems = Math.max(1, Number(limit || 3))
  const allowed = []
  const blockedSkills = []
  const securityAuditEvents = []

  for (const s of candidates) {
    if (allowed.length >= maxItems) break
    const text = readCandidateSkillTextForScan(s)
    const scan = scanSkillContent(text, { skillName: s.skillId || s.name || '', sourcePath: s.skillPath || '' })
    if (scan.verdict === 'BLOCK') {
      const auditEvent = makeSkillBlockedAuditEvent(s, scan)
      const sanitizedFindings = sanitizeFindingsForAudit(scan.findings)
      blockedSkills.push({
        skillId: s.skillId,
        name: s.name,
        repo: s.repo || '',
        verdict: scan.verdict,
        riskScore: scan.riskScore,
        findings: sanitizedFindings,
        auditEvent
      })
      if (auditEvent) securityAuditEvents.push(auditEvent)
      try {
        if (auditEvent) onSecurityAudit?.(auditEvent)
      } catch {
        // never break recall on audit callback failure
      }
      continue
    }
    if (scan.verdict === 'WARN') {
      allowed.push({
        ...s,
        securityWarning: {
          verdict: scan.verdict,
          riskScore: scan.riskScore,
          findings: sanitizeFindingsForAudit(scan.findings)
        }
      })
    } else {
      allowed.push(s)
    }
  }

  return { skills: allowed, blockedSkills, securityAuditEvents }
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

/**
 * Safely read a skill's `SKILL.md` or companion reference markdown (e.g. `CATALOG.md`).
 * Enforces strict path containment and refuses symlinks.
 */
export function readSkillContent({
  skillId,
  skillRef = '',
  file = 'SKILL.md',
  hubDir = DEFAULT_SKILL_HUB_DIR,
  maxChars = 24000
} = {}) {
  const cleanId = String(skillId || skillRef || '').trim().toLowerCase()
  if (!cleanId || !ALLOWED_SKILL_ID_RE.test(cleanId) || cleanId.includes('..')) {
    return { ok: false, error: `Invalid skillId: ${skillId}` }
  }
  const registry = loadSkillHubRegistry(hubDir)
  let meta = registry.skills[cleanId] || null
  if (!meta) {
    // Allow shorthand lookup by bare skill name (e.g. "emil-design-eng" -> "emilkowalski/emil-design-eng")
    const matches = Object.values(registry.skills).filter((s) => s.name === cleanId)
    if (matches.length === 1) meta = matches[0]
    else if (matches.length > 1) {
      return { ok: false, error: `Ambiguous skill name "${cleanId}"; specify one of: ${matches.map((m) => m.skillId).join(', ')}` }
    }
  }
  if (!meta) {
    return { ok: false, error: `Skill not found in Skill Hub: ${skillId}` }
  }

  const relFile = String(file || 'SKILL.md').trim().replace(/\\/g, '/').replace(/^\/+/, '')
  if (!relFile || relFile.includes('..')) {
    return { ok: false, error: `Invalid skill file path: ${file}` }
  }
  const baseDir = path.resolve(hubDir, meta.relDir)
  const targetPath = path.resolve(baseDir, relFile)
  if (!targetPath.startsWith(`${baseDir}${path.sep}`)) {
    return { ok: false, error: 'Refused path traversal outside skill directory' }
  }
  let st
  try {
    st = fs.lstatSync(targetPath)
  } catch {
    return { ok: false, error: `File not found: ${relFile}` }
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { ok: false, error: 'Refused symlink or non-regular file' }
  }
  const raw = fs.readFileSync(targetPath, 'utf8')
  const truncated = raw.length > maxChars
  return {
    ok: true,
    skillId: meta.skillId,
    name: meta.name,
    repo: meta.repo,
    commit: meta.commit || '',
    path: targetPath,
    extraFiles: meta.extraFiles || [],
    truncated,
    content: truncated ? `${raw.slice(0, maxChars)}\n\n... [truncated; full file at ${targetPath}]` : raw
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

const EXPLICIT_SKILL_SLASH_RE = /(?:^|\s)\/skill(?:-[a-z0-9-]+)?(?:\s|$)/i

const STRONG_UI_DOMAIN_SIGNAL_RE =
  /(?:前端|界面|动画|动效|弹窗|抽屉|按钮|手感|排版|布局|抖动|手势|拖拽|截断|溢出|破坏测试|审美|视觉|样式|配色|微交互|响应式|骨架屏|暗黑模式|深色模式|ui设计|界面设计|视觉设计|交互设计|设计系统)|\b(?:ui|ux|css|scss|less|html|dom|jsx|tsx|tailwind|react|vue|svelte|cls|layout|flexbox|hover|popover|modal|drawer|toast|sonner|gesture|break[- ]?ui|frontend|front[- ]?end|stylekit|stylesheet|styling|style|animation|animations|animate|keyframes|transition|micro[- ]?interaction|design[- ]?system|ui[- ]?design|visual[- ]?design|web[- ]?design|figma|topbar|sidebar|navbar|typography|responsive|dark[- ]?mode)\b/i

const AMBIGUOUS_DESIGN_OR_COMPONENT_RE = /\b(?:component|components|design|designed|designing)\b|(?:组件|设计)/i

const BACKEND_CLI_INFRA_SIGNAL_RE =
  /(?:后端|命令行|终端|守护进程|数据库|迁移|脚本|单测|单元测试|集成测试|进程|看门狗|调度器|协议|路由|索引|归档|部署|容器|集群|机队|温控|内核|系统架构|模块化|重构后端|纯调度|检索|管道|召回|知识库|记忆|架构|存储|同步|缓存|异步|唤醒)|\b(?:backend|back[- ]?end|cli|daemon|server|api|rpc|grpc|sql|sqlite|postgres|postgresql|mysql|redis|docker|kubernetes|k8s|systemd|launchd|cron|ssh|tailscale|pytest|unittest|worktree|watchdog|dispatcher|orchestrator|protocol|schema|migration|wal|stdout|stderr|syscall|applesmc|kernel|infra|infrastructure|devops|ci\/cd|bash|shell|pipeline|retrieval|recall|memory|storage|cache|graph|wiki|rag|embedding|bm25|vector)\b/i

const ASYNC_WAKEUP_PREFIX_RE = /^\[(?:异步完成唤醒|ASYNC_JOB_EVENT)/i

const FRONTEND_UI_SKILL_RE =
  /(?:emilkowalski|stylekit|frontend|animation|ui[-_ ]?polish|apple[-_ ]?design|design[-_ ]?eng|break[-_ ]?ui|layout[-_ ]?shift|gestures|motion|css|tailwind|popover|modal)/i

function hasExplicitUiDomainSignal(text) {
  const s = String(text || '').trim()
  if (!s) return false
  if (STRONG_UI_DOMAIN_SIGNAL_RE.test(s)) return true
  if (ASYNC_WAKEUP_PREFIX_RE.test(s)) return false
  if (AMBIGUOUS_DESIGN_OR_COMPONENT_RE.test(s) && !BACKEND_CLI_INFRA_SIGNAL_RE.test(s)) return true
  return false
}

function isFrontendUiSkill(skill) {
  if (!skill || typeof skill !== 'object') return false
  const blob = [
    skill.skillId,
    skill.name,
    skill.packId,
    skill.repo,
    ...(Array.isArray(skill.tags) ? skill.tags : []),
    skill.description
  ]
    .filter(Boolean)
    .join(' ')
  return FRONTEND_UI_SKILL_RE.test(blob)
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
  const hasSlashSkill = EXPLICIT_SKILL_SLASH_RE.test(cleanGoal) || EXPLICIT_SKILL_SLASH_RE.test(queryText)
  const enforceDomain = requireDomainSignal && !explicitQuery && !hasSlashSkill
  // Gate on the turn's active goal first so a stale UI thread title never causes off-domain recall on a backend turn.
  const domainProbeText = cleanGoal || cleanTitle
  const uiDomainMatched = hasExplicitUiDomainSignal(domainProbeText)
  if (enforceDomain && !uiDomainMatched) {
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
  const blockedSkills = Array.isArray(recalled.blockedSkills) ? [...recalled.blockedSkills] : []
  const securityAuditEvents = Array.isArray(recalled.securityAuditEvents) ? [...recalled.securityAuditEvents] : []
  const seenBlockedIds = new Set(blockedSkills.map((b) => b.skillId))

  const rawPicked = (recalled.skills || []).slice(0, limit)
  const picked = enforceDomain && !uiDomainMatched ? rawPicked.filter((s) => !isFrontendUiSkill(s)) : rawPicked
  if (picked.length === 0) {
    return {
      ok: true,
      matched: [],
      promptBlock: '',
      engine: recalled.engine,
      latencyMs: recalled.latencyMs,
      blockedSkills,
      securityAuditEvents
    }
  }

  const sections = []
  const allowedMatched = []
  for (const s of picked) {
    const loaded = readSkillContent({ skillId: s.skillId, hubDir, maxChars: maxCharsPerSkill })
    const rawContent = loaded.ok ? loaded.content : (s.description || '')
    const scan = scanSkillContent(rawContent, { skillName: s.skillId, sourcePath: s.skillPath || '' })
    if (scan.verdict === 'BLOCK') {
      if (!seenBlockedIds.has(s.skillId)) {
        seenBlockedIds.add(s.skillId)
        const auditEvent = makeSkillBlockedAuditEvent(s, scan)
        blockedSkills.push({
          skillId: s.skillId,
          name: s.name,
          repo: s.repo || '',
          verdict: scan.verdict,
          riskScore: scan.riskScore,
          findings: sanitizeFindingsForAudit(scan.findings),
          auditEvent
        })
        if (auditEvent) securityAuditEvents.push(auditEvent)
        try {
          if (auditEvent) onSecurityAudit?.(auditEvent)
        } catch {
          // never fail dispatch context on audit callback error
        }
      }
      continue
    }

    const securityWarning =
      scan.verdict === 'WARN'
        ? { verdict: scan.verdict, riskScore: scan.riskScore, findings: sanitizeFindingsForAudit(scan.findings) }
        : s.securityWarning || null

    const body = loaded.ok ? parseSkillFrontmatter(loaded.content).body.trim() : s.description
    allowedMatched.push({
      skillId: s.skillId,
      name: s.name,
      repo: s.repo,
      score: s.score,
      skillPath: s.skillPath,
      ...(securityWarning ? { securityWarning } : {})
    })
    sections.push(
      [
        `### Skill: ${s.skillId} (${s.repo})`,
        securityWarning
          ? `- [SECURITY_WARNING] riskScore=${securityWarning.riskScore} (${(securityWarning.findings || []).map((f) => f.code).join(', ')})`
          : null,
        `- Source SKILL.md (read full file if needed): ${s.skillPath}`,
        s.extraFiles?.length ? `- Companion references: ${s.extraFiles.join(', ')}` : null,
        '',
        body.slice(0, maxCharsPerSkill)
      ]
        .filter((x) => x !== null)
        .join('\n')
    )
  }

  const promptBlock =
    sections.length > 0
      ? ['[Skill Hub 按需召回规范 — 来自 memfw 检索引擎，仅本轮生效]', ...sections].join('\n\n')
      : ''

  return {
    ok: true,
    engine: recalled.engine,
    latencyMs: recalled.latencyMs,
    matched: allowedMatched,
    promptBlock,
    blockedSkills,
    securityAuditEvents
  }
}

/* ============================================================================
   Skill Lifecycle Engine (v9.3): Create · Learn · Update · Toggle · Remove
   All authored/learned skills live in `<hubDir>/packs/local/<name>/SKILL.md`
   and are immediately indexed by `memfw notes` for on-demand recall.
   ============================================================================ */

const LOCAL_PACK_ID = 'local'
const LOCAL_PACK_REPO = 'local/authored'
const SAFE_SKILL_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}$/

function normalizeLocalSkillSlug(rawName) {
  const slug = String(rawName || '')
    .trim()
    .toLowerCase()
    .replace(/^local\//, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  if (!slug || !SAFE_SKILL_SLUG_RE.test(slug)) {
    throw new Error(`Invalid skill name "${rawName}". Expected 2-63 lowercase letters, digits, or hyphens.`)
  }
  return slug
}

function normalizeSkillTags(tags) {
  const arr = Array.isArray(tags)
    ? tags
    : typeof tags === 'string'
      ? tags.split(/[,，\s]+/)
      : []
  return Array.from(
    new Set(
      arr
        .map((t) => String(t || '').trim().toLowerCase())
        .filter((t) => t && t.length <= 40)
    )
  ).slice(0, 12)
}

function formatSkillDocument({ name, description, tags = [], body = '', origin = 'local-created' }) {
  const cleanDesc = String(description || '').replace(/\r?\n+/g, ' ').trim()
  const cleanTags = normalizeSkillTags(tags)
  const fmLines = [
    '---',
    `name: ${name}`,
    `description: ${JSON.stringify(cleanDesc || `Local skill ${name}`)}`,
    cleanTags.length > 0 ? `tags: [${cleanTags.join(', ')}]` : null,
    `origin: ${origin}`,
    '---'
  ].filter(Boolean)
  const cleanBody = String(body || '').trim()
  return `${fmLines.join('\n')}\n\n${cleanBody}\n`
}

function resolveRegistrySkill(registry, rawRef) {
  const ref = String(rawRef || '').trim().toLowerCase()
  if (!ref || ref.includes('..')) return { meta: null, error: `Invalid skill reference: ${rawRef}` }
  if (registry.skills[ref]) return { meta: registry.skills[ref], error: null }
  if (registry.skills[`local/${ref}`]) return { meta: registry.skills[`local/${ref}`], error: null }
  const matches = Object.values(registry.skills || {}).filter((s) => s.name === ref)
  if (matches.length === 1) return { meta: matches[0], error: null }
  if (matches.length > 1) {
    return {
      meta: null,
      error: `Ambiguous skill "${rawRef}"; specify one of: ${matches.map((m) => m.skillId).join(', ')}`
    }
  }
  return { meta: null, error: `Skill not found: ${rawRef}` }
}

function refreshLocalPackSummary(registry, nowIso) {
  const localIds = Object.values(registry.skills || {})
    .filter((s) => s.packId === LOCAL_PACK_ID)
    .map((s) => s.skillId)
    .sort()
  if (localIds.length === 0) {
    delete registry.packs[LOCAL_PACK_ID]
  } else {
    registry.packs[LOCAL_PACK_ID] = {
      packId: LOCAL_PACK_ID,
      repo: LOCAL_PACK_REPO,
      cloneUrl: '',
      commit: 'local',
      skillCount: localIds.length,
      skillIds: localIds,
      updatedAt: nowIso
    }
  }
  registry.updatedAt = nowIso
}

function writeLocalSkillAndCard({
  hubDir,
  slug,
  description,
  body,
  tags,
  origin,
  enabled = true,
  experienceCount = undefined,
  lastEvidenceAt = undefined
}) {
  const nowIso = new Date().toISOString()
  const skillId = `${LOCAL_PACK_ID}/${slug}`
  const relDir = `packs/${LOCAL_PACK_ID}/${slug}`
  const skillRelPath = `${relDir}/SKILL.md`
  const cardRelPath = `cards/${LOCAL_PACK_ID}__${slug}.md`

  const dstDir = path.join(hubDir, relDir)
  const cardsDir = path.join(hubDir, 'cards')
  fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 })
  fs.mkdirSync(cardsDir, { recursive: true, mode: 0o700 })

  const hasFrontmatter = /^---\r?\n[\s\S]*?\r?\n---/.test(String(body || '').trimStart())
  const fullMd = hasFrontmatter
    ? `${String(body).trim()}\n`
    : formatSkillDocument({ name: slug, description, tags, body, origin })
  const fm = parseSkillFrontmatter(fullMd)
  const effectiveDesc = String(description || fm.description || `Local skill ${slug}`).trim()
  const enrich = deriveBilingualEnrichment(slug, effectiveDesc, fm.body)
  const mergedTags = Array.from(new Set([...normalizeSkillTags(tags), ...fm.tags, ...enrich.tags, 'local']))

  fs.writeFileSync(path.join(hubDir, skillRelPath), fullMd, { encoding: 'utf8', mode: 0o600 })
  const cardMd = renderBilingualSkillCard({
    skillId,
    packId: LOCAL_PACK_ID,
    repo: LOCAL_PACK_REPO,
    commit: 'local',
    skillName: slug,
    description: effectiveDesc,
    body: fm.body,
    sourceRelPath: skillRelPath,
    extraFiles: []
  })
  fs.writeFileSync(path.join(hubDir, cardRelPath), cardMd, { encoding: 'utf8', mode: 0o600 })

  const registry = loadSkillHubRegistry(hubDir)
  const prevMeta = registry.skills[skillId] || null
  const nextExpCount =
    typeof experienceCount === 'number'
      ? experienceCount
      : Number(prevMeta?.experienceCount || 0)
  const nextEvidenceAt =
    lastEvidenceAt !== undefined
      ? lastEvidenceAt
      : prevMeta?.lastEvidenceAt || null
  registry.skills[skillId] = {
    skillId,
    name: slug,
    packId: LOCAL_PACK_ID,
    repo: LOCAL_PACK_REPO,
    commit: 'local',
    origin,
    enabled: enabled !== false,
    description: effectiveDesc,
    tags: mergedTags,
    relDir,
    skillRelPath,
    cardRelPath,
    extraFiles: [],
    bytes: Buffer.byteLength(fullMd, 'utf8'),
    experienceCount: nextExpCount,
    lastEvidenceAt: nextEvidenceAt,
    updatedAt: nowIso
  }
  refreshLocalPackSummary(registry, nowIso)
  writeJsonAtomicPrivate(path.join(hubDir, 'registry.json'), registry)

  return {
    skillId,
    skillPath: path.join(hubDir, skillRelPath),
    cardPath: path.join(hubDir, cardRelPath),
    meta: registry.skills[skillId]
  }
}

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
 * Harness² Experience Triplet contract (`cue` + `lesson` + `evidence`):
 * Every evidence-backed experience MUST carry all three non-empty fields so speculative
 * platitudes without real execution proof are rejected before entering Skill Hub.
 */
export function validateExperienceTriplet(exp) {
  if (!exp || typeof exp !== 'object') {
    return { ok: false, missing: ['cue', 'lesson', 'evidence'], value: null }
  }
  const cue = String(exp.cue || '').trim()
  const lesson = String(exp.lesson || '').trim()
  const evidence = String(exp.evidence || '').trim()
  const missing = []
  if (!cue) missing.push('cue')
  if (!lesson) missing.push('lesson')
  if (!evidence) missing.push('evidence')
  if (missing.length > 0) {
    return { ok: false, missing, value: null }
  }
  return {
    ok: true,
    missing: [],
    value: {
      cue: cue.slice(0, 400),
      lesson: lesson.slice(0, 800),
      evidence: evidence.slice(0, 800)
    }
  }
}

function normalizeTextForDedup(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

function formatExperienceBlock(exp) {
  return [
    `- **Cue**: ${exp.cue}`,
    `- **Lesson**: ${exp.lesson}`,
    `- **Evidence**: ${exp.evidence}`
  ].join('\n')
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
