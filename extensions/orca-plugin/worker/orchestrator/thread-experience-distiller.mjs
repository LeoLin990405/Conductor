/**
 * worker/orchestrator/thread-experience-distiller.mjs — Flagship 6-Step Experience Distiller (v20.0.0)
 *
 * Replaces single-message tail truncation with a structured, grounded, multi-tier distillation pipeline:
 *   Tier 1 (Local Flagship) : Ollama `qwen4:35b-a3b`  (36GB MoE, zero API cost, data stays local)
 *   Tier 2 (Local Backup)   : Ollama `gemma4:26b`     (16GB local alternate)
 *   Tier 3 (Cloud Assist)   : DeepSeek Cloud (`deepseek-chat`) — ONLY when `DEEPSEEK_API_KEY` is set
 *                             and `cloudAssist !== false`, strictly AFTER secret redaction
 *   Tier 4 (Offline Net)    : Enhanced Multi-Turn Deterministic Structured Extractor
 *
 * 6 Steps:
 *   1. Collect high-signal multi-turn corpus (goal, answered human decisions, error->fix recoveries,
 *      changedFiles, verify commands, review verdicts, final summary) — redacting secrets FIRST.
 *   2. Distill into strict 6-field JSON schema (`oneLiner`, `decisions`, `pitfalls`, `openRisks`,
 *      `keyFiles`, `verifyCmds`).
 *   3. Ground every file, verifyCmd, and pitfall/decision evidence verbatim against real thread text
 *      (hallucinated paths/commands dropped; ungrounded entries flagged `verified: false`).
 *   4. Cross-thread dedup/merge (newer + verified wins on same-topic entries).
 *   5. Dual-channel admission: compact structured digest -> `target.inheritedHandoffs[]`; ONLY
 *      `verified: true` + injection-clean entries -> `memfw` async queue.
 *   6. Audit metadata (`distiller`, `verifiedCount`, `droppedHallucinations`, `redacted: true`, `latencyMs`).
 *
 * Pure Node.js 20+ ESM, zero runtime npm dependencies, zero cycles (`INV-SDD-3`).
 */

import {
  DEFAULT_PIPELINE_CLOUD_BASE_URL,
  DEFAULT_PIPELINE_CLOUD_MODEL,
  DEFAULT_PIPELINE_LOCAL_BASE_URL,
  DEFAULT_PIPELINE_LOCAL_MODELS,
  canAutoPromoteAfterReview,
  resolveModelPipeline,
  runCloudReview,
  runPipelineTextJson,
  shouldTriggerCloudReview
} from '../decision/index.mjs'
import { redactSecretTokens, scanSkillContent } from '../knowledge/index.mjs'

export const DEFAULT_LOCAL_DISTILLER_MODELS = DEFAULT_PIPELINE_LOCAL_MODELS
export const DEFAULT_OLLAMA_CHAT_URL = `${DEFAULT_PIPELINE_LOCAL_BASE_URL}/api/chat`
export const DEFAULT_DEEPSEEK_CHAT_URL = `${DEFAULT_PIPELINE_CLOUD_BASE_URL}/chat/completions`
export const DEFAULT_DEEPSEEK_MODEL = DEFAULT_PIPELINE_CLOUD_MODEL

const VERIFY_CMD_RE =
  /`((?:[A-Z_][A-Z0-9_]*=[^\s`]+\s+)*(?:uv\s+run\s+|python3?\s+-m\s+)?(?:node\s+--test|pytest|go\s+test|cargo\s+test|npm\s+(?:test|run\s+build)|orca\s+plugin\s+validate)[^`\n;；，,]{0,100})`/gi
const REVIEW_VERDICT_RE = /\b(?:VERDICT\s*[:：]\s*(?:APPROVE_WITH_NITS|APPROVE|REQUEST_CHANGES)|P[01]\s*[:=：]\s*\d+|无阻塞问题|审查通过|打回)\b/i

function cleanText(raw, maxLen = 280) {
  const s = redactSecretTokens(String(raw || '')).replace(/\s+/g, ' ').trim()
  return s.length > maxLen ? `${s.slice(0, Math.max(1, maxLen - 1))}…` : s
}

function normMatch(raw) {
  return String(raw || '').toLowerCase().replace(/\s+/g, ' ').trim()
}

/**
 * Step 1: Collect high-signal, secret-redacted multi-turn corpus across ALL rounds.
 */
export function collectThreadDistillationCorpus(thread, { maxCorpusChars = 4800 } = {}) {
  const msgs = Array.isArray(thread?.messages) ? thread.messages : []
  const knownFiles = new Set()
  const verifyCmdsFound = new Set()
  const decisionsRaw = []
  const errorRecoveries = []
  const reviewHighlights = []
  const fullChunks = []

  const firstUser = msgs.find((m) => m?.role === 'user' && String(m.content || '').trim())
  const lastAsst = [...msgs].reverse().find((m) => m?.role === 'assistant' && String(m.content || '').trim())

  for (let i = 0; i < msgs.length; i += 1) {
    const m = msgs[i]
    const content = redactSecretTokens(String(m?.content || '').trim())
    if (content) {
      fullChunks.push(content)
      for (const hit of content.matchAll(VERIFY_CMD_RE)) {
        if (verifyCmdsFound.size < 8) verifyCmdsFound.add(cleanText(hit[1], 140))
      }
      if (m?.role === 'assistant' && REVIEW_VERDICT_RE.test(content) && reviewHighlights.length < 4) {
        reviewHighlights.push(cleanText(content, 280))
      }
    }

    if (m?.error) fullChunks.push(redactSecretTokens(String(m.error)))
    if (m?.attention?.answeredAt) {
      const q = cleanText(m.attention.question || '', 160)
      const a = cleanText(m.attention.answer || '', 180)
      decisionsRaw.push({ question: q, answer: a })
      if (q) fullChunks.push(q)
      if (a) fullChunks.push(a)
    }

    if (m?.role === 'assistant' && (m.status === 'error' || m.status === 'failed' || m.error)) {
      const nextOk = msgs.slice(i + 1).find((nm) => nm?.role === 'assistant' && nm.status !== 'error' && nm.status !== 'failed' && String(nm.content || '').trim())
      if (errorRecoveries.length < 4) {
        errorRecoveries.push({
          error: cleanText(m.error || m.content || 'error', 200),
          recovery: nextOk ? cleanText(nextOk.content, 220) : ''
        })
      }
    }

    for (const d of Array.isArray(m?.delegations) ? m.delegations : []) {
      if (d?.status === 'failed' && d.error && errorRecoveries.length < 4) {
        errorRecoveries.push({ error: cleanText(d.error, 200), recovery: '' })
      }
      for (const f of Array.isArray(d?.changedFiles) ? d.changedFiles : []) {
        const p = String(f?.path || f || '').trim()
        if (p && knownFiles.size < 16) knownFiles.add(p)
      }
    }
  }

  const parts = [
    `标题: ${cleanText(thread?.title || '历史工单', 120)}`,
    `分支: ${cleanText(thread?.worktreeName || '', 80)} | 轮数: ${Math.ceil(msgs.length / 2)}`,
    firstUser ? `初始目标:\n${cleanText(firstUser.content, 600)}` : '',
    decisionsRaw.length > 0
      ? `人工拍板记录 (${decisionsRaw.length}):\n${decisionsRaw.map((d) => `- Q: ${d.question} => A: ${d.answer}`).join('\n')}`
      : '',
    errorRecoveries.length > 0
      ? `报错与修复转折:\n${errorRecoveries.map((e) => `- 报错: ${e.error}${e.recovery ? ` | 后续修复: ${e.recovery}` : ''}`).join('\n')}`
      : '',
    reviewHighlights.length > 0 ? `审查结论:\n${reviewHighlights.map((r) => `- ${r}`).join('\n')}` : '',
    knownFiles.size > 0 ? `真实改动文件: ${Array.from(knownFiles).join(', ')}` : '',
    verifyCmdsFound.size > 0 ? `真实验证命令: ${Array.from(verifyCmdsFound).join(' | ')}` : '',
    lastAsst ? `末尾总结:\n${cleanText(lastAsst.content, 1000)}` : ''
  ].filter(Boolean)

  // Include concise mid-thread assistant snapshots if room remains (never drop middle rounds of long threads)
  let corpusText = parts.join('\n\n')
  if (corpusText.length < maxCorpusChars - 600 && msgs.length > 6) {
    const midAssts = msgs
      .filter((m, idx) => idx > 1 && idx < msgs.length - 1 && m?.role === 'assistant' && String(m.content || '').trim())
    const step = Math.max(1, Math.floor(midAssts.length / 4))
    const sampled = []
    for (let i = 0; i < midAssts.length && sampled.length < 4; i += step) {
      sampled.push(cleanText(midAssts[i].content, 420))
    }
    if (sampled.length > 0) {
      corpusText = `${corpusText}\n\n中间轮次抽样:\n${sampled.map((s) => `- ${s}`).join('\n')}`
    }
  }

  return {
    corpusText: corpusText.slice(0, maxCorpusChars),
    groundingTextNorm: normMatch([thread?.title || '', ...fullChunks, ...Array.from(knownFiles), ...Array.from(verifyCmdsFound)].join('\n')),
    knownFiles: Array.from(knownFiles),
    verifyCmdsFound: Array.from(verifyCmdsFound),
    decisionsRaw,
    errorRecoveries,
    turns: Math.ceil(msgs.length / 2),
    lastSummary: cleanText(lastAsst?.content || firstUser?.content || thread?.title || '', 320)
  }
}

function buildDistillMessages(corpusText) {
  return [
    {
      role: 'system',
      content: [
        '你是工程经验提炼器。只根据提供的脱敏对话素材提炼可复用工程经验，严禁编造任何未出现的文件路径、命令、报错或结论。',
        '必须只返回合法 JSON 对象，固定 6 个字段：',
        '{',
        '  "oneLiner": "一句话结论(<=80字)",',
        '  "decisions": [{"choice":"做了什么决定","why":"原因","reversible":true,"evidence":"原素材里的短引文或关键词"}],',
        '  "pitfalls": [{"symptom":"现象","rootCause":"根因","fix":"修复方式","evidence":"原素材里的报错/命令/测试结果"}],',
        '  "openRisks": ["遗留风险或待办"],',
        '  "keyFiles": ["仅填写原素材出现过的文件路径，最多10个"],',
        '  "verifyCmds": [{"cmd":"原素材出现过的命令","result":"结果"}]',
        '}'
      ].join('\n')
    },
    { role: 'user', content: corpusText }
  ]
}

/**
 * Step 3: Verify every extracted file, command, decision, and pitfall against real thread text.
 * Drops hallucinated paths/commands and flags ungrounded entries `verified: false`.
 */
export function groundDistilledDigest(raw, corpus) {
  const obj = raw && typeof raw === 'object' ? raw : {}
  const knownLower = new Set((corpus.knownFiles || []).map((f) => f.toLowerCase()))
  const haystack = corpus.groundingTextNorm || ''
  let droppedHallucinations = 0
  let verifiedCount = 0

  const isGroundedToken = (val) => {
    const clean = normMatch(val)
    if (!clean || clean.length < 3) return false
    if (haystack.includes(clean)) return true
    // Check base filename or first meaningful 10-char fragment
    const base = clean.split('/').at(-1) || clean
    return base.length >= 4 && haystack.includes(base)
  }

  const keyFiles = []
  for (const f of Array.isArray(obj.keyFiles) ? obj.keyFiles : []) {
    const clean = cleanText(f, 160)
    if (!clean) continue
    if (knownLower.has(clean.toLowerCase()) || isGroundedToken(clean)) {
      if (!keyFiles.includes(clean) && keyFiles.length < 10) keyFiles.push(clean)
    } else {
      droppedHallucinations += 1
    }
  }
  for (const kf of corpus.knownFiles || []) {
    if (!keyFiles.includes(kf) && keyFiles.length < 10) keyFiles.push(kf)
  }

  const verifyCmds = []
  for (const v of Array.isArray(obj.verifyCmds) ? obj.verifyCmds : []) {
    const cmd = cleanText(v?.cmd || v, 140)
    if (!cmd) continue
    if (isGroundedToken(cmd)) {
      verifyCmds.push({ cmd, result: cleanText(v?.result || '', 80) })
    } else {
      droppedHallucinations += 1
    }
  }

  const decisions = (Array.isArray(obj.decisions) ? obj.decisions : []).slice(0, 6).map((d) => {
    const ev = cleanText(d?.evidence || '', 160)
    const verified = Boolean(ev && isGroundedToken(ev))
    if (verified) verifiedCount += 1
    return {
      choice: cleanText(d?.choice || '', 180),
      why: cleanText(d?.why || '', 180),
      reversible: d?.reversible !== false,
      evidence: ev,
      verified
    }
  }).filter((d) => d.choice)

  const pitfalls = (Array.isArray(obj.pitfalls) ? obj.pitfalls : []).slice(0, 6).map((p) => {
    const ev = cleanText(p?.evidence || '', 180)
    const verified = Boolean(ev && isGroundedToken(ev))
    if (verified) verifiedCount += 1
    return {
      symptom: cleanText(p?.symptom || '', 160),
      rootCause: cleanText(p?.rootCause || '', 180),
      fix: cleanText(p?.fix || '', 180),
      evidence: ev,
      verified
    }
  }).filter((p) => p.symptom || p.fix)

  const openRisks = (Array.isArray(obj.openRisks) ? obj.openRisks : [])
    .map((r) => cleanText(r, 180))
    .filter(Boolean)
    .slice(0, 6)

  return {
    oneLiner: cleanText(obj.oneLiner || corpus.lastSummary, 160),
    decisions,
    pitfalls,
    openRisks,
    keyFiles,
    verifyCmds,
    verifiedCount,
    droppedHallucinations
  }
}

export function buildDeterministicStructuredDigest(corpus) {
  const decisions = (corpus.decisionsRaw || []).slice(0, 6).map((d) => ({
    choice: d.answer,
    why: d.question,
    reversible: true,
    evidence: d.answer.slice(0, 80),
    verified: Boolean(d.answer)
  }))
  const pitfalls = (corpus.errorRecoveries || []).slice(0, 4).map((e) => ({
    symptom: e.error.slice(0, 120),
    rootCause: '',
    fix: e.recovery.slice(0, 160),
    evidence: e.error.slice(0, 100),
    verified: Boolean(e.error)
  }))
  return {
    oneLiner: cleanText(corpus.lastSummary, 160),
    decisions,
    pitfalls,
    openRisks: [],
    keyFiles: (corpus.knownFiles || []).slice(0, 10),
    verifyCmds: (corpus.verifyCmdsFound || []).slice(0, 6).map((cmd) => ({ cmd, result: '' })),
    verifiedCount: decisions.filter((d) => d.verified).length + pitfalls.filter((p) => p.verified).length,
    droppedHallucinations: 0
  }
}

/**
 * Full async flagship experience distillation pipeline (unified `model-pipeline/v1`):
 *   Tier 2 Local flagship (Ollama / OpenAI-MLX: `gemma4:26b` -> `qwen4:35b-a3b`)
 *   -> Tier 3 DeepSeek Cloud Final Review (Mode C: `local_then_cloud_review`, redacted)
 *      or fallback if local failed (`generation !== review` avoids self-review)
 *   -> Tier 4 deterministic structured fallback
 */
export async function distillThreadExperience(
  thread,
  {
    localModels = null,
    ollamaUrl = '',
    cloudAssist = true,
    localOnly = false,
    reviewMode = null,
    highImpact = true,
    deepSeekApiKey = '',
    deepSeekUrl = '',
    deepSeekModel = '',
    localTimeoutMs = null,
    cloudTimeoutMs = null,
    pipeline = null,
    fetchImpl = globalThis.fetch,
    now = Date.now()
  } = {}
) {
  const startedAt = Date.now()
  const corpus = collectThreadDistillationCorpus(thread)
  const resolved = pipeline || resolveModelPipeline({
    overrides: {
      ...(ollamaUrl ? { local: { baseUrl: String(ollamaUrl).replace(/\/api\/chat$/, '') } } : {}),
      ...(deepSeekUrl || deepSeekModel
        ? {
            cloud: {
              ...(deepSeekUrl ? { baseUrl: String(deepSeekUrl).replace(/\/chat\/completions$/, '') } : {}),
              ...(deepSeekModel ? { model: deepSeekModel } : {})
            }
          }
        : {})
    }
  })

  const effectiveMode = localOnly
    ? 'local_only'
    : (reviewMode || resolved.review?.highImpactMode || 'local_then_cloud_review')

  const run = await runPipelineTextJson({
    messages: buildDistillMessages(corpus.corpusText),
    pipeline: resolved,
    localModels: Array.isArray(localModels) && localModels.length > 0 ? localModels : null,
    localOnly: effectiveMode === 'local_only',
    cloudAssist,
    explicitCloudKey: deepSeekApiKey,
    redactFn: redactSecretTokens,
    temperature: 0.1,
    maxTokens: 520,
    localTimeoutMs,
    cloudTimeoutMs,
    fetchImpl
  })

  const rawParsed = run.ok ? run.parsed : null
  const distiller = run.ok ? run.engine : 'deterministic-structured'
  const attempts = run.attempts || []

  const structured = rawParsed
    ? groundDistilledDigest(rawParsed, corpus)
    : buildDeterministicStructuredDigest(corpus)

  let cloudReview = {
    ok: true,
    status: 'not_required',
    verdict: null,
    reason: 'not_triggered',
    triggerReason: 'not_triggered',
    issues: [],
    suggestedFixes: [],
    confidence: null,
    summary: '',
    reviewedBy: null,
    redacted: true,
    latencyMs: 0
  }

  if (effectiveMode === 'local_only') {
    cloudReview.reason = 'local_only'
  } else if (!cloudAssist) {
    cloudReview.reason = 'cloud_assist_disabled'
  } else if (run.tier === 'cloud') {
    // Cloud already authored this digest because local failed; skip redundant self-review.
    cloudReview.reason = 'cloud_primary_author'
  } else if (run.ok && run.tier === 'local') {
    const decision = shouldTriggerCloudReview({
      mode: effectiveMode,
      highImpact,
      anomalies: structured.droppedHallucinations,
      pipeline: resolved
    })
    if (decision.trigger) {
      cloudReview = await runCloudReview({
        taskKind: 'thread_experience_distill',
        draft: {
          oneLiner: structured.oneLiner,
          decisions: structured.decisions,
          pitfalls: structured.pitfalls,
          openRisks: structured.openRisks,
          keyFiles: structured.keyFiles,
          verifyCmds: structured.verifyCmds
        },
        evidence: corpus.corpusText,
        localChecks: {
          verifiedCount: structured.verifiedCount,
          droppedHallucinations: structured.droppedHallucinations,
          knownFilesCount: (corpus.knownFiles || []).length
        },
        triggerReason: decision.reason,
        pipeline: resolved,
        explicitCloudKey: deepSeekApiKey,
        redactFn: redactSecretTokens,
        timeoutMs: cloudTimeoutMs,
        fetchImpl
      })
    } else {
      cloudReview.reason = decision.reason
    }
  } else if (effectiveMode === 'local_then_cloud_review' && resolved.review?.failClosedOnUnavailable !== false) {
    cloudReview = {
      ...cloudReview,
      ok: false,
      status: 'pending_review',
      reason: 'local_unavailable',
      triggerReason: 'local_unavailable'
    }
  }

  return {
    sourceThreadId: String(thread?.id || ''),
    title: cleanText(thread?.title || '历史工单', 120),
    worktreeName: String(thread?.worktreeName || ''),
    turns: corpus.turns,
    updatedAt: Number(thread?.updatedAt || 0),
    consolidatedAt: now,
    summary: structured.oneLiner,
    decisions: structured.decisions,
    pitfalls: structured.pitfalls,
    openRisks: structured.openRisks,
    keyFiles: structured.keyFiles,
    verifyCmds: structured.verifyCmds,
    decisionCount: structured.decisions.length,
    verifiedCount: structured.verifiedCount,
    droppedHallucinations: structured.droppedHallucinations,
    distiller,
    reviewMode: effectiveMode,
    cloudReview,
    canPromoteToMemfw: canAutoPromoteAfterReview(cloudReview),
    redacted: true,
    latencyMs: Date.now() - startedAt,
    attempts
  }
}

/**
 * Step 5 helper: Convert a grounded, review-approved digest into ONLY verified, injection-safe memfw queue items.
 */
export function selectVerifiedMemfwEntries(digest, projectKey = 'project') {
  if (!digest || typeof digest !== 'object') return []
  if (!canAutoPromoteAfterReview(digest.cloudReview)) return []
  const items = []
  for (const d of Array.isArray(digest.decisions) ? digest.decisions : []) {
    if (!d?.verified || !d.choice) continue
    const text = `[决策 · ${projectKey}] ${d.choice}${d.why ? `（原因：${d.why}）` : ''} | 证据：${d.evidence}`
    if (scanSkillContent(text, { skillName: 'thread-handoff' }).verdict === 'BLOCK') continue
    items.push({ text: redactSecretTokens(text), tier: 'experience', tags: ['thread-decision', projectKey] })
  }
  for (const p of Array.isArray(digest.pitfalls) ? digest.pitfalls : []) {
    if (!p?.verified || (!p.symptom && !p.fix)) continue
    const text = `[踩坑 · ${projectKey}] 现象：${p.symptom}${p.rootCause ? ` | 根因：${p.rootCause}` : ''}${p.fix ? ` | 修复：${p.fix}` : ''} | 证据：${p.evidence}`
    if (scanSkillContent(text, { skillName: 'thread-handoff' }).verdict === 'BLOCK') continue
    items.push({ text: redactSecretTokens(text), tier: 'experience', tags: ['thread-pitfall', projectKey] })
  }
  return items
}
