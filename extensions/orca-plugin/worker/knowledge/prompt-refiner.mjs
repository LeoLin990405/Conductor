/**
 * prompt-refiner.mjs — AlphaCN-Aligned Pre-Send Prompt Refiner & Emergent Personal Engineering Profile (Conductor v11.0).
 *
 * Design invariants:
 * - Zero-preset personal profile ("blank canvas"): starts completely empty and learns ONLY
 *   from explicit user confirmations, dimension toggles, custom additions, and tweaks.
 * - Persisted atomically at `~/.conductor/personal-profile.json` (`0600`, write-tmp-rename).
 * - Fast deterministic baseline ALWAYS works offline with zero LLM latency; optional `callLlm`
 *   hook enhances the draft and fails open to the deterministic baseline on any error.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { classifyPromptRefineNeed } from '../decision/index.mjs'
import { detectRepoIntelligenceCapabilities } from './aoci-adapter.mjs'

export const SHORT_PROMPT_AUTO_THRESHOLD = 64

export const DEFAULT_DEV_DIMENSIONS = Object.freeze([
  Object.freeze({
    id: 'scope_boundaries',
    label: '目标范围与改动边界',
    detail: '明确涉及模块、受保护范围与禁止触碰的文件或域边界',
    checked: true,
    source: 'default'
  }),
  Object.freeze({
    id: 'architecture_invariants',
    label: '架构约束与接口兼容',
    detail: '遵守现有分层/导出契约，不破坏公共接口与零依赖约束',
    checked: true,
    source: 'default'
  }),
  Object.freeze({
    id: 'edge_cases_errors',
    label: '边界条件与容错策略',
    detail: '覆盖空输入、并发/原子写入、超时降级与明确错误处理',
    checked: true,
    source: 'default'
  }),
  Object.freeze({
    id: 'verification_tests',
    label: '验证方式与回归测试',
    detail: '补充针对性单测并在隔离环境跑通回归，输出实测结果',
    checked: true,
    source: 'default'
  }),
  Object.freeze({
    id: 'rollback_safety',
    label: '可回滚性与安全卫生',
    detail: '避免泄露本机敏感路径或凭证，保持改动小步清晰可回滚',
    checked: false,
    source: 'default'
  }),
  Object.freeze({
    id: 'deliverable_summary',
    label: '交付清单与关键取舍',
    detail: '完成后汇总变更文件、核心方案理由及未验证项',
    checked: false,
    source: 'default'
  })
])

const CONTROL_REPLIES = new Set([
  // Chinese short control/ack replies
  '好',
  '好的',
  '好吧',
  '行',
  '行吧',
  '可以',
  '可以了',
  '可以的',
  '没问题',
  '继续',
  '继续吧',
  '继续推进',
  '开始',
  '开始吧',
  '开始做',
  '开始做吧',
  '可以了开始做吧',
  '可以开始做吧',
  '好的开始吧',
  '搞吧',
  '开干',
  '确认',
  '确认执行',
  '同意',
  '批准',
  '好了',
  '全部按默认',
  '按默认',
  '默认即可',
  '按这个做',
  '就这样',
  '取消',
  '算了',
  '停止',
  '暂停',
  '跳过',
  '不用了',
  '谢谢',
  '收到',
  '明白',
  '知道了',
  '开始',
  '执行',
  '下一步',
  '通过',
  // English short control/ack replies
  'ok',
  'okay',
  'yes',
  'yep',
  'yeah',
  'y',
  'no',
  'nope',
  'n',
  'go',
  'go ahead',
  'continue',
  'proceed',
  'confirm',
  'confirmed',
  'approve',
  'approved',
  'stop',
  'cancel',
  'abort',
  'skip',
  'done',
  'thanks',
  'thx',
  'lgtm',
  'ship it',
  'default',
  'all default'
])

const STRUCTURED_PROMPT_RE = /(?:^#{1,4}\s|^[-*•]\s|^\d+[.)]\s|```)/m

function createBlankPersonalProfile() {
  return {
    version: 1,
    updatedAt: null,
    totalCommits: 0,
    confirmCount: 0,
    sendOriginalCount: 0,
    dimensionWeights: {},
    customDimensions: [],
    recentTweaks: []
  }
}

export function getDefaultPersonalProfilePath() {
  return path.join(os.homedir(), '.conductor', 'personal-profile.json')
}

function resolveProfilePath(profilePath) {
  return profilePath ? path.resolve(String(profilePath)) : getDefaultPersonalProfilePath()
}

function atomicWritePrivateJson(filePath, data) {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    try {
      fs.chmodSync(tmpPath, 0o600)
    } catch {
      // ignore chmod failures on non-POSIX filesystems
    }
    fs.renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath)
    } catch {
      // ignore cleanup error
    }
    throw err
  }
}

/**
 * Determine whether a raw composer input should automatically trigger the pre-send PromptRefinerCard.
 * Returns false for empty, `/slash` commands, short control replies, multi-line text,
 * already-structured prompts, or inputs outside `3..SHORT_PROMPT_AUTO_THRESHOLD` chars.
 */
export function shouldSuggestAutoRefine(rawText) {
  if (typeof rawText !== 'string') return false
  const trimmed = rawText.trim()
  if (!trimmed) return false
  if (trimmed.startsWith('/')) return false
  if (trimmed.includes('\n') || trimmed.includes('\r')) return false
  if (STRUCTURED_PROMPT_RE.test(trimmed)) return false

  const normalizedReply = trimmed
    .toLowerCase()
    .replace(/[。！!？?，,、~～.\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  const compactReply = normalizedReply.replace(/[，,、。！!？?~～.\s]+/g, '')
  if (!normalizedReply || CONTROL_REPLIES.has(normalizedReply) || CONTROL_REPLIES.has(compactReply)) return false

  if (trimmed.length < 3 || trimmed.length > SHORT_PROMPT_AUTO_THRESHOLD) return false
  return true
}

function normalizeDimensionItem(raw, idx = 0) {
  if (typeof raw === 'string') {
    const label = raw.trim().slice(0, 48)
    if (!label) return null
    return {
      id: `dim_${idx}_${crypto.createHash('sha1').update(label).digest('hex').slice(0, 6)}`,
      label,
      detail: '',
      checked: true,
      source: 'custom'
    }
  }
  if (!raw || typeof raw !== 'object') return null
  const label = String(raw.label || raw.title || '').trim().slice(0, 48)
  if (!label) return null
  return {
    id: String(raw.id || `dim_${idx}_${crypto.createHash('sha1').update(label).digest('hex').slice(0, 6)}`).trim(),
    label,
    detail: String(raw.detail || '').trim().slice(0, 200),
    checked: raw.checked !== false,
    source: String(raw.source || 'default').trim()
  }
}

/**
 * Pure, deterministic markdown prompt composer (zero I/O).
 * Re-called instantly on client or server whenever dimensions are toggled or edited.
 */
export function composeRefinedPrompt({
  originalPrompt = '',
  intentLabel = '',
  targetModules = [],
  dimensions = [],
  clarifyingAssumptions = [],
  repoSummary = ''
} = {}) {
  const goal = String(originalPrompt || '').trim()
  const intent = String(intentLabel || '').trim()
  const modules = (Array.isArray(targetModules) ? targetModules : [])
    .map((m) => String(m || '').trim())
    .filter(Boolean)
  const dims = (Array.isArray(dimensions) ? dimensions : [])
    .map((d, idx) => normalizeDimensionItem(d, idx))
    .filter((d) => d && d.checked !== false)
  const assumptions = (Array.isArray(clarifyingAssumptions) ? clarifyingAssumptions : [])
    .map((a) => String(a || '').trim())
    .filter(Boolean)
  const repo = String(repoSummary || '').trim()

  const sections = []

  const headerLine = intent ? `## 任务目标（${intent}）` : '## 任务目标'
  sections.push(`${headerLine}\n${goal || '（待补充任务描述）'}`)

  if (modules.length > 0) {
    sections.push(`## 涉及范围\n${modules.map((m) => `- ${m}`).join('\n')}`)
  }

  if (repo) {
    sections.push(`## 仓库上下文\n${repo}`)
  }

  if (dims.length > 0) {
    const dimLines = dims.map((d) => (d.detail ? `- **${d.label}**：${d.detail}` : `- **${d.label}**`))
    sections.push(`## 核查与执行维度\n${dimLines.join('\n')}`)
  }

  if (assumptions.length > 0) {
    sections.push(`## 默认前提与边界\n${assumptions.map((a) => `- ${a}`).join('\n')}`)
  }

  sections.push('## 推进方式\n- 入口确认后按上述范围与维度自动推进，完成时给出变更清单与实测验证结果。')

  return sections.join('\n\n')
}

/**
 * Read the user's emergent personal engineering profile (`0600`).
 * Zero-preset blank canvas when file does not exist or is unreadable.
 */
export function readPersonalProfile(profilePath) {
  const target = resolveProfilePath(profilePath)
  try {
    if (!fs.existsSync(target)) return createBlankPersonalProfile()
    const raw = fs.readFileSync(target, 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return createBlankPersonalProfile()
    return {
      version: 1,
      updatedAt: parsed.updatedAt || null,
      totalCommits: Number(parsed.totalCommits || 0),
      confirmCount: Number(parsed.confirmCount || 0),
      sendOriginalCount: Number(parsed.sendOriginalCount || 0),
      dimensionWeights:
        parsed.dimensionWeights && typeof parsed.dimensionWeights === 'object' && !Array.isArray(parsed.dimensionWeights)
          ? parsed.dimensionWeights
          : {},
      customDimensions: Array.isArray(parsed.customDimensions) ? parsed.customDimensions : [],
      recentTweaks: Array.isArray(parsed.recentTweaks) ? parsed.recentTweaks : []
    }
  } catch {
    return createBlankPersonalProfile()
  }
}

/**
 * Atomically persist the personal engineering profile (`0600`, write-tmp-rename).
 */
export function savePersonalProfile(profile, profilePath) {
  const target = resolveProfilePath(profilePath)
  const sanitized = {
    version: 1,
    updatedAt: new Date().toISOString(),
    totalCommits: Math.max(0, Number(profile?.totalCommits || 0)),
    confirmCount: Math.max(0, Number(profile?.confirmCount || 0)),
    sendOriginalCount: Math.max(0, Number(profile?.sendOriginalCount || 0)),
    dimensionWeights:
      profile?.dimensionWeights && typeof profile.dimensionWeights === 'object' && !Array.isArray(profile.dimensionWeights)
        ? profile.dimensionWeights
        : {},
    customDimensions: Array.isArray(profile?.customDimensions) ? profile.customDimensions.slice(0, 24) : [],
    recentTweaks: Array.isArray(profile?.recentTweaks) ? profile.recentTweaks.slice(0, 12) : []
  }
  atomicWritePrivateJson(target, sanitized)
  return { ok: true, path: target, profile: sanitized }
}

/**
 * Record a confirmed/rejected prompt refinement interaction into the emergent personal profile.
 */
export function recordProfileCommit({
  selectedDimensions = [],
  removedDimensions = [],
  addedDimensions = [],
  action = 'confirm',
  tweakInstruction = '',
  profilePath
} = {}) {
  const profile = readPersonalProfile(profilePath)
  const nowIso = new Date().toISOString()

  profile.totalCommits += 1
  const normalizedAction = String(action || 'confirm').trim().toLowerCase()
  if (normalizedAction === 'send_original' || normalizedAction === 'original') {
    profile.sendOriginalCount += 1
  } else {
    profile.confirmCount += 1
  }

  const ensureWeight = (label) => {
    const prev = profile.dimensionWeights[label]
    if (prev && typeof prev === 'object') return prev
    const created = { selected: 0, removed: 0, added: 0, score: 0, updatedAt: nowIso }
    profile.dimensionWeights[label] = created
    return created
  }

  for (const rawLabel of Array.isArray(selectedDimensions) ? selectedDimensions : []) {
    const label = String(rawLabel || '').trim().slice(0, 48)
    if (!label) continue
    const w = ensureWeight(label)
    w.selected += 1
    w.score = Number((w.score + 1).toFixed(2))
    w.updatedAt = nowIso
  }

  for (const rawLabel of Array.isArray(removedDimensions) ? removedDimensions : []) {
    const label = String(rawLabel || '').trim().slice(0, 48)
    if (!label) continue
    const w = ensureWeight(label)
    w.removed += 1
    w.score = Number((w.score - 1.5).toFixed(2))
    w.updatedAt = nowIso
  }

  for (const rawLabel of Array.isArray(addedDimensions) ? addedDimensions : []) {
    const label = String(rawLabel || '').trim().slice(0, 48)
    if (!label) continue
    const w = ensureWeight(label)
    w.added += 1
    w.score = Number((w.score + 1.5).toFixed(2))
    w.updatedAt = nowIso

    const existingCustom = profile.customDimensions.find((c) => c && c.label === label)
    if (existingCustom) {
      existingCustom.count = Number(existingCustom.count || 0) + 1
      existingCustom.lastUsedAt = nowIso
    } else {
      profile.customDimensions.push({ label, count: 1, lastUsedAt: nowIso })
    }
  }

  profile.customDimensions.sort((a, b) => Number(b.count || 0) - Number(a.count || 0))
  profile.customDimensions = profile.customDimensions.slice(0, 24)

  const tweak = String(tweakInstruction || '').trim().slice(0, 160)
  if (tweak) {
    profile.recentTweaks = [tweak, ...profile.recentTweaks.filter((t) => t !== tweak)].slice(0, 12)
  }

  return savePersonalProfile(profile, profilePath)
}

function inferIntentLabel(text) {
  const s = String(text || '')
  if (/修复|修一下|修掉|报错|崩溃|异常|卡死|超时|失败|bug|fix|crash|error|broken|timeout/i.test(s)) {
    return '故障排查与修复'
  }
  if (/重构|优化|提速|整理|拆解|瘦身|refactor|optimi[sz]e|cleanup|perf/i.test(s)) {
    return '重构与优化'
  }
  if (/测试|单测|回归|验证|审查|审计|review|audit|test|verify|check/i.test(s)) {
    return '验证与代码审计'
  }
  if (/文档|readme|changelog|注释|说明|doc\b|docs\b/i.test(s)) {
    return '文档更新'
  }
  if (/新增|添加|实现|支持|接入|做一个|加上|开发|build|add|implement|create|feat/i.test(s)) {
    return '功能实现'
  }
  return '工程任务推进'
}

function extractTargetModules(text, worktreeInfo) {
  const out = []
  const seen = new Set()
  const add = (val) => {
    const clean = String(val || '').trim()
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    out.push(clean)
  }

  // Extract explicit file/path references from prompt text
  const pathRe = /(?:[a-zA-Z0-9_-]+\/)+[a-zA-Z0-9_.-]+|\b[a-zA-Z0-9_-]+\.(?:mjs|cjs|js|ts|tsx|jsx|json|py|go|rs|md|css)\b/g
  for (const m of String(text || '').matchAll(pathRe)) {
    add(m[0])
    if (out.length >= 6) break
  }

  // Add sanitized worktree/project label (never leak absolute home paths)
  const wtLabel = String(worktreeInfo?.displayName || worktreeInfo?.name || '').trim()
  if (wtLabel && !wtLabel.includes('/')) {
    add(wtLabel)
  } else if (worktreeInfo?.path && typeof worktreeInfo.path === 'string') {
    const base = path.basename(worktreeInfo.path)
    if (base && out.length === 0) add(base)
  }

  return out.slice(0, 6)
}

function buildBaselineDimensions(currentDraft, profile, tweakInstruction) {
  const baseDims =
    Array.isArray(currentDraft?.dimensions) && currentDraft.dimensions.length > 0
      ? currentDraft.dimensions.map((d, idx) => normalizeDimensionItem(d, idx)).filter(Boolean)
      : DEFAULT_DEV_DIMENSIONS.map((d) => ({ ...d }))

  const appliedTraits = []
  const weights = profile?.dimensionWeights || {}

  // Apply emergent personal preferences only when learned (zero presets on blank canvas)
  if (Number(profile?.totalCommits || 0) > 0) {
    for (const dim of baseDims) {
      const w = weights[dim.label]
      if (!w || typeof w !== 'object') continue
      if (Number(w.score || 0) <= -1.5) {
        dim.checked = false
        appliedTraits.push(`默认跳过「${dim.label}」`)
      } else if (Number(w.score || 0) >= 1) {
        dim.checked = true
        if (dim.source === 'default') dim.source = 'personal'
        appliedTraits.push(`偏好保留「${dim.label}」`)
      }
    }

    const existingLabels = new Set(baseDims.map((d) => d.label))
    const learnedCustom = Array.isArray(profile?.customDimensions) ? profile.customDimensions : []
    let injected = 0
    for (const item of learnedCustom) {
      if (!item || !item.label || existingLabels.has(item.label)) continue
      const w = weights[item.label]
      if (w && Number(w.score || 0) < 0) continue
      baseDims.push({
        id: `personal_${crypto.createHash('sha1').update(item.label).digest('hex').slice(0, 8)}`,
        label: item.label,
        detail: '由你的历史确认记录自动沉淀的关注维度',
        checked: true,
        source: 'personal'
      })
      existingLabels.add(item.label)
      appliedTraits.push(`自动补充「${item.label}」`)
      injected += 1
      if (injected >= 3) break
    }
  }

  const tweak = String(tweakInstruction || '').trim()
  if (tweak) {
    const isNegativeTweak = /^(?:不要|别|去掉|移除|忽略|跳过|skip|no\s+|without\s+|remove\s+)/i.test(tweak)
    if (isNegativeTweak) {
      for (const dim of baseDims) {
        if (tweak.includes(dim.label.slice(0, 2))) {
          dim.checked = false
        }
      }
    } else if (!baseDims.some((d) => d.label === tweak.slice(0, 32))) {
      baseDims.push({
        id: `tweak_${crypto.createHash('sha1').update(tweak).digest('hex').slice(0, 8)}`,
        label: tweak.slice(0, 32),
        detail: `用户补充微调要求：${tweak}`,
        checked: true,
        source: 'tweak'
      })
    }
  }

  return { dimensions: baseDims, appliedTraits }
}

function buildClarifyingAssumptions({ intentLabel, caps, tweakInstruction }) {
  const assumptions = []
  if (intentLabel === '故障排查与修复') {
    assumptions.push('先定位根因并补充复现/回归测试，再提交最小化修复')
  } else if (intentLabel === '重构与优化') {
    assumptions.push('保持对外接口与既有测试行为不变，优先低风险渐进重构')
  } else {
    assumptions.push('优先复用仓库现有约定与分层架构，不引入多余外部依赖')
  }

  if (caps?.hasAoci || caps?.hasCodeGraph) {
    const tools = [caps.hasAoci ? 'AOCI 索引' : '', caps.hasCodeGraph ? 'CodeGraph' : ''].filter(Boolean).join(' / ')
    assumptions.push(`优先只读查阅 ${tools} 定位代码，且不在并行 worktree 中改动 aoci.*.txt`)
  }

  const tweak = String(tweakInstruction || '').trim()
  if (tweak) {
    assumptions.push(`本轮定向微调：${tweak}`)
  }

  return assumptions
}

function normalizeSemanticNeed(value) {
  const clean = String(value || '').trim().toLowerCase()
  if (clean === 'ready_as_is' || clean === 'needs_light_clarification' || clean === 'needs_structuring') {
    return clean
  }
  return null
}

function buildLightClarificationLines({ originalPrompt, targetModules, intentLabel, caps, tweakInstruction }) {
  const lines = []
  const tweak = String(tweakInstruction || '').trim()
  if (tweak) {
    lines.push(`本轮重点：${tweak}`)
  }
  if (!Array.isArray(targetModules) || targetModules.length === 0) {
    lines.push('范围确认：明确涉及的模块/文件及不改动边界')
  }
  if (lines.length < 2 && !/测试|单测|回归|验证|跑通|test|verify|check/i.test(String(originalPrompt || ''))) {
    lines.push('验证确认：明确完成后的测试或回归验证方式')
  }
  if (lines.length < 2 && intentLabel === '故障排查与修复') {
    lines.push('复现确认：补充触发条件、报错信息或期望行为')
  }
  if (lines.length === 0 && (caps?.hasAoci || caps?.hasCodeGraph)) {
    const tools = [caps.hasAoci ? 'AOCI 索引' : '', caps.hasCodeGraph ? 'CodeGraph' : ''].filter(Boolean).join(' / ')
    lines.push(`代码定位：优先只读参考 ${tools}`)
  }
  return lines.slice(0, 2)
}

function composeLightClarifiedPrompt(originalPrompt, lines = []) {
  const goal = String(originalPrompt || '').trim()
  const items = (Array.isArray(lines) ? lines : []).map((l) => String(l || '').trim()).filter(Boolean).slice(0, 2)
  if (!goal) return items.map((l) => `- ${l}`).join('\n')
  if (items.length === 0) return goal
  return `${goal}\n\n补充确认：\n${items.map((l) => `- ${l}`).join('\n')}`
}

function tryParseLlmJson(rawResult) {
  if (!rawResult) return null
  if (typeof rawResult === 'object' && !Array.isArray(rawResult)) return rawResult
  const text = String(rawResult || '').trim()
  if (!text) return null
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1].trim() : text
  const firstBrace = candidate.indexOf('{')
  const lastBrace = candidate.lastIndexOf('}')
  if (firstBrace < 0 || lastBrace <= firstBrace) return null
  try {
    const parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Refine a raw user prompt into a structured, editable engineering draft.
 * Always succeeds via deterministic baseline (applying learned personal profile preferences)
 * and optionally enhances via `callLlm` with fail-open fallback.
 */
export async function refinePromptDraft({
  rawText = '',
  tweakInstruction = '',
  currentDraft = null,
  worktreeInfo = null,
  repoCapabilities = null,
  personalProfile = null,
  callLlm = null,
  semanticNeed = null,
  policy = null,
  fetchImpl = globalThis.fetch,
  env = process.env
} = {}) {
  const startMs = Date.now()
  const tweak = String(tweakInstruction || '').trim()
  const originalPrompt =
    tweak && currentDraft?.originalPrompt
      ? String(currentDraft.originalPrompt).trim()
      : String(rawText || currentDraft?.originalPrompt || '').trim()

  const profile =
    personalProfile && typeof personalProfile === 'object'
      ? personalProfile
      : readPersonalProfile()

  const caps =
    repoCapabilities && typeof repoCapabilities === 'object'
      ? repoCapabilities
      : worktreeInfo?.path
        ? detectRepoIntelligenceCapabilities(worktreeInfo.path)
        : null

  const hasAoci = Boolean(caps?.hasAoci)
  const hasCodeGraph = Boolean(caps?.hasCodeGraph)
  const repoSummary = caps && (hasAoci || hasCodeGraph) ? String(caps.summaryLine || '') : ''

  let intentLabel =
    (tweak && currentDraft?.intentLabel) || inferIntentLabel(`${originalPrompt} ${tweak}`)
  let targetModules = extractTargetModules(`${originalPrompt} ${tweak}`, worktreeInfo)
  if (targetModules.length === 0 && Array.isArray(currentDraft?.targetModules)) {
    targetModules = currentDraft.targetModules.slice(0, 6)
  }

  let effectiveNeed = normalizeSemanticNeed(semanticNeed)
  let semanticSource = effectiveNeed ? 'caller' : 'default_structured'
  if (!effectiveNeed && policy && typeof policy === 'object' && originalPrompt && !tweak) {
    try {
      const classified = await classifyPromptRefineNeed({
        policy,
        userDraft: originalPrompt,
        fallbackNeed: 'needs_structuring',
        fetchImpl,
        env
      })
      effectiveNeed = normalizeSemanticNeed(classified?.need) || 'needs_structuring'
      semanticSource = String(classified?.source || 'systemone')
    } catch {
      effectiveNeed = 'needs_structuring'
      semanticSource = 'fallback_error'
    }
  }
  if (!effectiveNeed) effectiveNeed = 'needs_structuring'

  const blankCanvas = Number(profile?.totalCommits || 0) === 0

  // Mode 1: Clear, specific prompt — preserve user wording verbatim without wrapping in a rigid template.
  if (effectiveNeed === 'ready_as_is') {
    const summary = '需求已经清晰具体，无需硬套模板，可直接发送'
    const latencyMs = Math.max(0, Date.now() - startMs)
    return {
      ok: true,
      refineMode: 'pass_through',
      refinedText: originalPrompt,
      summary,
      draft: {
        originalPrompt,
        intentLabel,
        targetModules,
        dimensions: [],
        clarifyingAssumptions: [],
        assumptions: [],
        expandedPrompt: originalPrompt,
        refinedText: originalPrompt,
        refineMode: 'pass_through',
        summary,
        repoSummary,
        appliedTraits: []
      },
      meta: {
        usedLlm: false,
        refineMode: 'pass_through',
        semanticNeed: effectiveNeed,
        semanticSource,
        latencyMs,
        hasAoci,
        hasCodeGraph,
        blankCanvas,
        usedTraitsCount: 0
      }
    }
  }

  // Mode 2: Mostly clear prompt — keep user wording cleanly with only 1-2 targeted clarification lines.
  if (effectiveNeed === 'needs_light_clarification') {
    const lightLines = buildLightClarificationLines({
      originalPrompt,
      targetModules,
      intentLabel,
      caps,
      tweakInstruction: tweak
    })
    const lightText = composeLightClarifiedPrompt(originalPrompt, lightLines)
    const lightDimensions = lightLines.map((line, idx) => ({
      id: `light_${idx}_${crypto.createHash('sha1').update(line).digest('hex').slice(0, 6)}`,
      label: line.slice(0, 28),
      detail: '',
      checked: true,
      source: 'default'
    }))
    const summary = '意图已清晰，仅补充 1–2 项关键确认，避免冗长模板'
    const latencyMs = Math.max(0, Date.now() - startMs)
    return {
      ok: true,
      refineMode: 'light_clarify',
      refinedText: lightText,
      summary,
      draft: {
        originalPrompt,
        intentLabel,
        targetModules,
        dimensions: lightDimensions,
        clarifyingAssumptions: lightLines,
        assumptions: lightLines,
        expandedPrompt: lightText,
        refinedText: lightText,
        refineMode: 'light_clarify',
        summary,
        repoSummary,
        appliedTraits: []
      },
      meta: {
        usedLlm: false,
        refineMode: 'light_clarify',
        semanticNeed: effectiveNeed,
        semanticSource,
        latencyMs,
        hasAoci,
        hasCodeGraph,
        blankCanvas,
        usedTraitsCount: 0
      }
    }
  }

  // Mode 3: Brief/vague prompt — full structured draft with emergent personal preferences & optional LLM enhancement.
  const { dimensions: baseDimensions, appliedTraits } = buildBaselineDimensions(currentDraft, profile, tweak)
  let dimensions = baseDimensions
  let clarifyingAssumptions = buildClarifyingAssumptions({ intentLabel, caps, tweakInstruction: tweak })

  let usedLlm = false
  if (typeof callLlm === 'function' && originalPrompt) {
    try {
      const llmResp = await callLlm({
        rawText: originalPrompt,
        tweakInstruction: tweak,
        currentDraft,
        baselineDraft: {
          originalPrompt,
          intentLabel,
          targetModules,
          dimensions,
          clarifyingAssumptions,
          repoSummary
        },
        personalProfile: profile,
        repoCapabilities: caps
      })
      const parsed = tryParseLlmJson(llmResp)
      if (parsed) {
        usedLlm = true
        if (typeof parsed.intentLabel === 'string' && parsed.intentLabel.trim()) {
          intentLabel = parsed.intentLabel.trim().slice(0, 48)
        }
        if (Array.isArray(parsed.targetModules) && parsed.targetModules.length > 0) {
          targetModules = parsed.targetModules
            .map((m) => String(m || '').trim())
            .filter(Boolean)
            .slice(0, 6)
        }
        if (Array.isArray(parsed.dimensions) && parsed.dimensions.length > 0) {
          const normalized = parsed.dimensions
            .map((d, idx) => normalizeDimensionItem(d, idx))
            .filter(Boolean)
            .slice(0, 10)
          if (normalized.length > 0) dimensions = normalized
        }
        if (Array.isArray(parsed.clarifyingAssumptions) && parsed.clarifyingAssumptions.length > 0) {
          clarifyingAssumptions = parsed.clarifyingAssumptions
            .map((a) => String(a || '').trim())
            .filter(Boolean)
            .slice(0, 6)
        }
      }
    } catch {
      // strict fail-open to deterministic baseline
      usedLlm = false
    }
  }

  const expandedPrompt = composeRefinedPrompt({
    originalPrompt,
    intentLabel,
    targetModules,
    dimensions,
    clarifyingAssumptions,
    repoSummary
  })

  const latencyMs = Math.max(0, Date.now() - startMs)

  return {
    ok: true,
    refineMode: 'structured',
    refinedText: expandedPrompt,
    summary: '',
    draft: {
      originalPrompt,
      intentLabel,
      targetModules,
      dimensions,
      clarifyingAssumptions,
      assumptions: clarifyingAssumptions,
      expandedPrompt,
      refinedText: expandedPrompt,
      refineMode: 'structured',
      summary: '',
      repoSummary,
      appliedTraits
    },
    meta: {
      usedLlm,
      refineMode: 'structured',
      semanticNeed: effectiveNeed,
      semanticSource,
      latencyMs,
      hasAoci,
      hasCodeGraph,
      blankCanvas,
      usedTraitsCount: appliedTraits.length
    }
  }
}
