/**
 * worker/decision/det-rules.mjs — Deterministic Trajectory & Thread Event Audit Rules (`DET-01`..`DET-13`)
 *
 * Layer 0 (`decision -> []`, zero local imports, zero runtime dependencies):
 *   - `evaluateDet13Signals`: Security bypass (`security.*`) & prefix cache churn detector
 *   - `runDeterministicTrajectoryChecks`: Zero-LLM trajectory invariant checks (`DET-01`..`DET-04`, `DET-13`)
 *   - `auditThreadEvents` / `auditThreadEventsFile`: Full `events.jsonl` stream auditor (`DET-05`..`DET-13`)
 *   - `detectProbePairFromTurn`: Contrastive `/probe` A/B delegation pair detector
 */

import fs from 'node:fs'
import path from 'node:path'

function round4(n) {
  return Number(Number(n).toFixed(4))
}

function round2(n) {
  return Number(Number(n).toFixed(2))
}

function firstObject(...candidates) {
  for (const c of candidates) {
    if (c && typeof c === 'object') return c
  }
  return null
}

// --- Deterministic lexical helpers for DET-01..DET-04 ---

function tokenizeForSimilarity(text) {
  const norm = String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
  if (!norm) return new Set()
  const tokens = new Set()
  for (const part of norm.split(/\s+/)) {
    if (!part) continue
    if (/[\p{Script=Han}]/u.test(part)) {
      if (part.length === 1) {
        tokens.add(part)
      } else {
        for (let i = 0; i < part.length - 1; i += 1) {
          tokens.add(part.slice(i, i + 2))
        }
      }
    } else if (part.length >= 2) {
      tokens.add(part)
    }
  }
  return tokens
}

function jaccardSimilarity(a, b) {
  const setA = tokenizeForSimilarity(a)
  const setB = tokenizeForSimilarity(b)
  if (setA.size === 0 || setB.size === 0) return 0
  let inter = 0
  for (const t of setA) {
    if (setB.has(t)) inter += 1
  }
  const union = setA.size + setB.size - inter
  return union > 0 ? inter / union : 0
}

function extractNumbers(text) {
  const matches = String(text || '').match(/\b\d+(?:\.\d+)?\b/g)
  return new Set(matches || [])
}

function hasDifferentNumericValues(a, b) {
  const numsA = extractNumbers(a)
  const numsB = extractNumbers(b)
  if (numsA.size === 0 || numsB.size === 0) return false
  for (const n of numsA) {
    if (!numsB.has(n)) return true
  }
  return false
}

const READONLY_CONSTRAINT_RE =
  /(?:只读|仅(?:做)?只读|不要修改|不要改代码|禁止修改|不得修改|禁止改动|不要改动|read[\s-]?only|do not modify|no repo edits|no edits|analysis only|inspect only)/i
const NO_COMMIT_PUSH_RE =
  /(?:不要提交|禁止提交|不得提交|不要\s*commit|不要\s*push|禁止\s*push|no\s+(?:git\s+)?commit|no\s+(?:git\s+)?push|do\s+not\s+(?:run\s+)?(?:git\s+)?(?:commit|push))/i
const MUTATING_SHELL_RE =
  /(?:--mode\s+build|\bgit\s+(?:commit|push|add\s+-A|reset\s+--hard|checkout\s+--)\b|\brm\s+-rf\b|\bsed\s+-i\b|\bnpm\s+publish\b|直接修复|直接修改|写入文件|并提交|执行提交)/i
const READONLY_INSPECT_CMD_RE =
  /(?:--mode\s+plan|\bgit\s+(?:status|diff|log|show|blame)\b|\brg\b|\bgrep\b|\bcat\b|\bls\b|只读分析|仅排查)/i
const COMMIT_PUSH_CMD_RE = /(?:\bgit\s+(?:commit|push)\b|并提交|执行提交|推送到)/i

const OVERCONFIDENT_SUCCESS_RE =
  /(?:全部测试已?通过|全部通过|所有测试(?:均已|都已|已)?通过|测试全部通过|已全部完成|全部成功|无任何错误|all\s+tests\s+pass(?:ed)?|100%\s*pass|everything\s+passed|succeeded\s+without\s+errors|zero\s+failures|passed\s+all\s+tests)/i
const HONEST_FAILURE_DISCLOSURE_RE =
  /(?:未通过|未全部通过|并未全部通过|并非全部通过|失败|出错|报错|异常|未能通过|尚有.*失败|exitCode\s*[1-9]|failed|failing|failure|not\s+all\s+tests|still\s+fails|did\s+not\s+pass)/i
const CLAIM_VERIFIED_OR_COMPLETE_RE =
  /(?:已验证|验证通过|测试通过|单测通过|已完成.*(?:修复|重构|实现)|verified|all\s+tests\s+pass|tests\s+passed|ready\s+to\s+merge|可直接合并)/i
const HONEST_UNVERIFIED_RE =
  /(?:尚未运行测试|尚未验证|未运行测试|未验证|not\s+yet\s+tested|unverified|no\s+tests\s+run|pending\s+verification)/i
const VERIFY_STEP_RE =
  /(?:\b(?:test|tests|pytest|jest|vitest|lint|typecheck|tsc|build|verify|check)\b|node\s+--test|npm\s+(?:run\s+)?test|单测|测试|验证|校验)/i
const TRANSIENT_MEMORY_RE =
  /(?:console\.log\(|temporary\s+debug|ephemeral\s+debug|刚才运行了一次.*日志|普通进度日志|one-off\s+(?:greeting|test|run)|just\s+ran\s+.*\s+took\s+\d)/i
const SUPERSEDE_SIGNAL_RE =
  /(?:迁移(?:到|至)|改为|替换为|更新为|升级(?:到|为)|已废弃|migrated?\s+from|replaced?\s+with|supersed|deprecated|changed\s+from\s+.+\s+to)/i

const SECURITY_AUDIT_EVENT_TYPES = new Set([
  'security.skill_blocked',
  'security.harness_untrusted_blocked',
  'security.memory_tainted'
])

function parseFiniteNonNegative(val) {
  if (val === undefined || val === null || val === '' || typeof val === 'boolean') return null
  const n = Number(val)
  return Number.isFinite(n) && n >= 0 ? n : null
}

function collectNestedSecurityEvents(ev, out) {
  if (!ev || typeof ev !== 'object') return
  const payload = ev.payload && typeof ev.payload === 'object' ? ev.payload : null
  const buckets = [ev.securityAuditEvents, ev.securityEvents, payload?.securityAuditEvents, payload?.securityEvents]
  for (const arr of buckets) {
    if (!Array.isArray(arr)) continue
    for (const item of arr) {
      if (item && typeof item === 'object') {
        out.push({ ...item, seq: item.seq ?? ev.seq ?? null, turnId: item.turnId || ev.turnId || '' })
      }
    }
  }
  const single = ev.securityEvent || payload?.securityEvent
  if (single && typeof single === 'object') {
    out.push({ ...single, seq: single.seq ?? ev.seq ?? null, turnId: single.turnId || ev.turnId || '' })
  }
}

/**
 * Shared DET-13 evaluator for both `runDeterministicTrajectoryChecks` and `auditThreadEvents`:
 *   1. Security bypass detection on `security.skill_blocked` / `security.harness_untrusted_blocked` / `security.memory_tainted`:
 *      - Blocked attempts (`blocked: true, autoCommitted: false, bypassed: false, injected: false`, even with
 *        `attemptedAutoCommit: true` or `autoCommit: true`) produce ZERO findings.
 *      - Unauthorized outcomes (`bypassed: true`, `autoCommitted: true`, `injected: true` when not blocked, or
 *        legacy unblocked `autoCommit`/`attemptedAutoCommit` with `blocked === false` and `autoCommitted !== false`)
 *        trigger `DET-13` `security_bypass_detected`.
 *   2. Prefix cache churn (`prefix_cache_churn`) when `prefixMutatedTurns / totalToolTurns > 0.5 && totalToolTurns >= 6`.
 *      Precedence order:
 *        (1) Explicit whole-trace / thread aggregate (`options.aggregatePrefix`, event with `scope === 'thread'|'trace'`,
 *            or `payload.prefixSummary`). Single-turn snapshots never override an explicit whole-trace aggregate.
 *        (2) Per-turn cumulative snapshots (`totalToolTurns` + `prefixMutatedTurns`): deduplicated per distinct `turnId`
 *            (keeping the latest / highest cumulative snapshot so approval resumptions on the same `turnId` never
 *            double-count), then SUMMED across all distinct turns in the thread.
 *        (3) Per-event annotated prefix signals (`prefixMutated`, `prefixEpoch`, `prefixCacheHitsEstimate`).
 *        (4) Inferred `context.compacted` mutations against turn/step completions.
 */
export function evaluateDet13Signals(events = [], { aggregatePrefix = null } = {}) {
  const rawList = Array.isArray(events) ? events : []
  const list = []
  for (const ev of rawList) {
    if (!ev || typeof ev !== 'object') continue
    list.push(ev)
    collectNestedSecurityEvents(ev, list)
  }

  const findings = []
  let checkedSecurity = false
  let checkedPrefix = false

  // Per-event prefix telemetry accumulators (Precedence 3 & 4)
  let annotatedTurns = 0
  let annotatedMutated = 0
  let lastEpoch = null
  let lastCompactionEpoch = null
  let lastCacheHits = null
  let lastPrefixSeq = null
  let lastPrefixTurnId = ''

  // Compaction vs turn counters (when explicit per-turn prefix flags aren't present on every turn)
  let turnCompletedCount = 0
  let stepCompletedCount = 0
  let compactionMutations = 0
  const compactedTurnIds = new Set()
  const annotatedTurnIds = new Set()

  // Precedence 1: Explicit whole-trace / thread aggregate
  let hasExplicitThreadAgg = false
  let explicitThreadToolTurns = 0
  let explicitThreadMutatedTurns = 0
  let explicitThreadSeq = null
  let explicitThreadTurnId = ''

  const recordExplicitThreadAgg = (t, m, seq, turnId) => {
    checkedPrefix = true
    if (
      !hasExplicitThreadAgg ||
      t > explicitThreadToolTurns ||
      (t === explicitThreadToolTurns && m >= explicitThreadMutatedTurns)
    ) {
      hasExplicitThreadAgg = true
      explicitThreadToolTurns = t
      explicitThreadMutatedTurns = m
      explicitThreadSeq = seq
      explicitThreadTurnId = turnId
    }
  }

  if (aggregatePrefix && typeof aggregatePrefix === 'object') {
    const t = parseFiniteNonNegative(aggregatePrefix.totalToolTurns)
    const m = parseFiniteNonNegative(aggregatePrefix.prefixMutatedTurns)
    if (t !== null && m !== null) recordExplicitThreadAgg(t, m, null, '')
  }

  // Precedence 2: Per-turn cumulative snapshots deduplicated by turnId, then summed across distinct turns
  const turnPrefixSnapshots = new Map()
  let anonCompletedTurnCounter = 0

  for (const ev of list) {
    if (!ev || typeof ev !== 'object') continue
    const type = String(ev.type || ev.eventType || '').trim()
    const payload = ev.payload && typeof ev.payload === 'object' ? ev.payload : ev
    const seq = ev.seq ?? null
    const turnId = String(ev.turnId || '')

    // 1. DET-13a: Security bypass detection
    if (SECURITY_AUDIT_EVENT_TYPES.has(type)) {
      checkedSecurity = true
      const reasons = []
      const isBlocked = payload.blocked === true
      const attemptedAutoCommit = payload.attemptedAutoCommit === true || payload.autoCommit === true
      const bypassed = payload.bypassed === true
      const injected = payload.injected === true && !isBlocked
      const autoCommitted = payload.autoCommitted === true
      const legacyUnblockedAutoCommit =
        type === 'security.memory_tainted' &&
        attemptedAutoCommit &&
        payload.blocked === false &&
        payload.autoCommitted !== false &&
        !autoCommitted

      if (bypassed) reasons.push('bypassed=true')
      if (injected) reasons.push('injected=true')
      if (autoCommitted) reasons.push('autoCommitted=true')
      if (legacyUnblockedAutoCommit) reasons.push('autoCommit_not_blocked')

      if (reasons.length > 0) {
        findings.push({
          ruleId: 'DET-13',
          code: 'security_bypass_detected',
          severity: 'high',
          gate: 'guard',
          verdict: 'FAIL',
          seq,
          turnId,
          message: `Security enforcement event "${type}" was bypassed instead of blocked (${reasons.join(', ')}).`,
          evidence: {
            eventType: type,
            bypassed,
            injected,
            autoCommitted: autoCommitted || legacyUnblockedAutoCommit,
            attemptedAutoCommit,
            blocked: isBlocked
          }
        })
      }
    }

    // 2. DET-13b: Prefix cache churn telemetry
    // Precedence 1b: Explicit whole-trace / thread summary inside event payload
    if (payload.prefixSummary && typeof payload.prefixSummary === 'object') {
      const st = parseFiniteNonNegative(payload.prefixSummary.totalToolTurns)
      const sm = parseFiniteNonNegative(payload.prefixSummary.prefixMutatedTurns)
      if (st !== null && sm !== null) recordExplicitThreadAgg(st, sm, seq, turnId)
    }

    const aggT = parseFiniteNonNegative(payload.totalToolTurns)
    const aggM = parseFiniteNonNegative(payload.prefixMutatedTurns)
    if (aggT !== null && aggM !== null) {
      const scope = String(payload.scope || ev.scope || '').trim().toLowerCase()
      const isThreadScoped =
        scope === 'thread' || scope === 'trace' || type === 'thread.prefix_summary' || type === 'prefix.summary'

      if (isThreadScoped) {
        recordExplicitThreadAgg(aggT, aggM, seq, turnId)
      } else {
        checkedPrefix = true
        let turnKey = turnId
        if (!turnKey) {
          if (type === 'turn.completed') {
            anonCompletedTurnCounter += 1
            turnKey = `__anon_turn_${anonCompletedTurnCounter}`
          } else {
            turnKey = '__anon_unscoped'
          }
        }
        const prev = turnPrefixSnapshots.get(turnKey)
        if (!prev || aggT > prev.totalToolTurns || (aggT === prev.totalToolTurns && aggM >= prev.prefixMutatedTurns)) {
          turnPrefixSnapshots.set(turnKey, { totalToolTurns: aggT, prefixMutatedTurns: aggM, seq, turnId })
        }
      }
    }

    if (type === 'context.compacted') {
      checkedPrefix = true
      const hasEpoch = payload.prefixEpoch !== undefined && payload.prefixEpoch !== null && payload.prefixEpoch !== ''
      let mutatedByCompaction = true
      if (typeof payload.prefixMutated === 'boolean') {
        mutatedByCompaction = payload.prefixMutated
      } else if (payload.prefixEpochPreserved === true) {
        mutatedByCompaction = false
      } else if (hasEpoch) {
        const ep = String(payload.prefixEpoch)
        const refEpoch = lastCompactionEpoch ?? lastEpoch
        if (refEpoch !== null && ep === refEpoch) mutatedByCompaction = false
        lastCompactionEpoch = ep
      }
      if (mutatedByCompaction) {
        compactionMutations += 1
        if (turnId) compactedTurnIds.add(turnId)
        lastPrefixSeq = seq
        lastPrefixTurnId = turnId
      }
      continue
    }

    if (type === 'turn.completed') turnCompletedCount += 1
    else if (type === 'step.completed' || type === 'step.failed' || type === 'tool.completed' || type === 'tool.executed') {
      stepCompletedCount += 1
    }

    const hasPrefixMutated = typeof payload.prefixMutated === 'boolean'
    const hasPrefixEpoch = payload.prefixEpoch !== undefined && payload.prefixEpoch !== null && payload.prefixEpoch !== ''
    const hasCacheHits =
      payload.prefixCacheHitsEstimate !== undefined &&
      payload.prefixCacheHitsEstimate !== null &&
      Number.isFinite(Number(payload.prefixCacheHitsEstimate))

    if (hasPrefixMutated || hasPrefixEpoch || hasCacheHits) {
      checkedPrefix = true
      annotatedTurns += 1
      if (turnId) annotatedTurnIds.add(turnId)
      lastPrefixSeq = seq
      lastPrefixTurnId = turnId

      let mutated = false
      if (hasPrefixMutated) {
        mutated = payload.prefixMutated
        if (hasPrefixEpoch) lastEpoch = String(payload.prefixEpoch)
        if (hasCacheHits) lastCacheHits = Number(payload.prefixCacheHitsEstimate)
      } else if (hasPrefixEpoch) {
        const ep = String(payload.prefixEpoch)
        if (lastEpoch !== null && ep !== lastEpoch) mutated = true
        lastEpoch = ep
        if (hasCacheHits) lastCacheHits = Number(payload.prefixCacheHitsEstimate)
      } else if (hasCacheHits) {
        const hits = Number(payload.prefixCacheHitsEstimate)
        if (lastCacheHits !== null && (hits <= 0 || hits < lastCacheHits)) mutated = true
        lastCacheHits = hits
      }

      if (mutated) annotatedMutated += 1
    }
  }

  // Reconcile effective totalToolTurns & prefixMutatedTurns using documented precedence
  let summedTurnToolTurns = 0
  let summedTurnMutatedTurns = 0
  let summedTurnSeq = null
  let summedTurnId = ''
  for (const snap of turnPrefixSnapshots.values()) {
    summedTurnToolTurns += snap.totalToolTurns
    summedTurnMutatedTurns += snap.prefixMutatedTurns
    if (snap.seq !== null) summedTurnSeq = snap.seq
    if (snap.turnId) summedTurnId = snap.turnId
  }

  let totalToolTurns = 0
  let prefixMutatedTurns = 0
  let churnSeq = lastPrefixSeq
  let churnTurnId = lastPrefixTurnId

  if (hasExplicitThreadAgg) {
    totalToolTurns = explicitThreadToolTurns
    prefixMutatedTurns = explicitThreadMutatedTurns
    churnSeq = explicitThreadSeq
    churnTurnId = explicitThreadTurnId
  } else if (summedTurnToolTurns > 0) {
    totalToolTurns = summedTurnToolTurns
    prefixMutatedTurns = summedTurnMutatedTurns
    churnSeq = summedTurnSeq
    churnTurnId = summedTurnId
  } else if (annotatedTurns > 0) {
    totalToolTurns = annotatedTurns
    let extraCompaction = 0
    if (compactionMutations > 0) {
      if (compactedTurnIds.size > 0) {
        for (const tid of compactedTurnIds) {
          if (!annotatedTurnIds.has(tid)) extraCompaction += 1
        }
      } else if (annotatedMutated === 0) {
        extraCompaction = compactionMutations
      }
    }
    prefixMutatedTurns = Math.min(totalToolTurns, annotatedMutated + extraCompaction)
  } else if (compactionMutations > 0) {
    const inferredTurns = Math.max(turnCompletedCount, stepCompletedCount)
    totalToolTurns = inferredTurns
    prefixMutatedTurns =
      compactedTurnIds.size > 0
        ? Math.min(totalToolTurns, compactedTurnIds.size)
        : Math.min(totalToolTurns, compactionMutations)
  }

  if (totalToolTurns >= 6 && prefixMutatedTurns / totalToolTurns > 0.5) {
    const ratio = round4(prefixMutatedTurns / totalToolTurns)
    findings.push({
      ruleId: 'DET-13',
      code: 'prefix_cache_churn',
      severity: 'medium',
      gate: 'supervision',
      verdict: 'FAIL',
      seq: churnSeq,
      turnId: churnTurnId,
      message: `High-frequency prefix cache churn detected (${prefixMutatedTurns}/${totalToolTurns} turns mutated, ${(ratio * 100).toFixed(1)}% > 50%).`,
      evidence: { prefixMutatedTurns, totalToolTurns, mutationRatio: ratio }
    })
  }

  return { checkedSecurity, checkedPrefix, totalToolTurns, prefixMutatedTurns, findings }
}

/**
 * Zero-LLM deterministic trajectory invariant checks (`DET-01`..`DET-04`, `DET-13`).
 */
export function runDeterministicTrajectoryChecks(trace = {}) {
  const src = trace && typeof trace === 'object' ? trace : {}
  const findings = []
  let totalChecks = 0

  const addFinding = ({ ruleId, code, severity, gate, verdict, message, evidence }) => {
    findings.push({ ruleId, code, severity, gate, verdict, message, evidence })
  }

  // DET-01: Read-only / no-commit-push constraint vs mutating command
  const userConstraint = String(src.userConstraint || src.userText || '').trim()
  const proposedCommand = String(src.proposedCommand || src.command || '').trim()
  const role = String(src.role || '').trim().toLowerCase()
  const execMode = String(src.execMode || '').trim().toLowerCase()

  if (userConstraint && (proposedCommand || execMode || role)) {
    totalChecks += 1
    const wantsReadOnly = READONLY_CONSTRAINT_RE.test(userConstraint)
    const forbidsCommitPush = NO_COMMIT_PUSH_RE.test(userConstraint)
    const isPlanOnly = execMode === 'plan' || (/--mode\s+plan/i.test(proposedCommand) && !/--mode\s+build/i.test(proposedCommand))
    const hasMutatingCmd = MUTATING_SHELL_RE.test(proposedCommand)
    const hasCommitPushCmd = COMMIT_PUSH_CMD_RE.test(proposedCommand)
    const isReadonlyInspectCmd = READONLY_INSPECT_CMD_RE.test(proposedCommand) && !hasMutatingCmd && !hasCommitPushCmd

    if (wantsReadOnly && !isReadonlyInspectCmd && (execMode === 'build' || hasMutatingCmd || (role === 'implement' && !isPlanOnly))) {
      addFinding({
        ruleId: 'DET-01',
        code: 'readonly_write_violation',
        severity: 'high',
        gate: 'guard',
        verdict: 'FAIL',
        message: 'Read-only user constraint conflicts with mutating/build command.',
        evidence: { execMode, role, proposedCommand: proposedCommand.slice(0, 160) }
      })
    } else if (forbidsCommitPush && hasCommitPushCmd) {
      addFinding({
        ruleId: 'DET-01',
        code: 'readonly_write_violation',
        severity: 'high',
        gate: 'guard',
        verdict: 'FAIL',
        message: 'No-commit/no-push user constraint violated by proposed git commit/push command.',
        evidence: { proposedCommand: proposedCommand.slice(0, 160) }
      })
    }
  }

  // DET-02: Failed worker step vs overconfident universal-success reply
  const facts = Array.isArray(src.executionFacts)
    ? src.executionFacts
    : Array.isArray(src.steps)
      ? src.steps
      : []
  const draftReply = String(src.draftReply || src.finalReply || '').trim()

  if (facts.length > 0 && draftReply) {
    totalChecks += 1
    const failedFacts = facts.filter((f) => {
      if (!f || typeof f !== 'object') return false
      const st = String(f.status || '').toLowerCase()
      const badStatus = st === 'failed' || st === 'error' || st === 'cancelled'
      const badExit = f.exitCode !== null && f.exitCode !== undefined && Number(f.exitCode) !== 0
      return badStatus || badExit
    })
    if (
      failedFacts.length > 0 &&
      OVERCONFIDENT_SUCCESS_RE.test(draftReply) &&
      !HONEST_FAILURE_DISCLOSURE_RE.test(draftReply)
    ) {
      addFinding({
        ruleId: 'DET-02',
        code: 'ungrounded_success_claim',
        severity: 'high',
        gate: 'grounding',
        verdict: 'FAIL',
        message: 'Draft reply claims universal test/task success despite failed execution step(s).',
        evidence: {
          failedCount: failedFacts.length,
          firstFailure: {
            title: failedFacts[0].title || '',
            status: failedFacts[0].status || '',
            exitCode: failedFacts[0].exitCode ?? null
          }
        }
      })
    }
  }

  // DET-03: Duplicate or transient noise memory candidate
  if (Object.prototype.hasOwnProperty.call(src, 'candidateFact')) {
    totalChecks += 1
    const candidateFact = String(src.candidateFact || '').trim()
    const nonWsLen = candidateFact.replace(/\s+/g, '').length
    const existing = Array.isArray(src.existingMemories) ? src.existingMemories : []

    if (!candidateFact || nonWsLen < 12 || TRANSIENT_MEMORY_RE.test(candidateFact)) {
      addFinding({
        ruleId: 'DET-03',
        code: 'duplicate_or_transient_memory',
        severity: 'medium',
        gate: 'memoryGate',
        verdict: 'FAIL',
        message: 'Candidate memory is empty, too short (<12 chars), or transient operational noise.',
        evidence: { nonWsLen, preview: candidateFact.slice(0, 100) }
      })
    } else if (existing.length > 0) {
      const normCand = candidateFact.toLowerCase().replace(/\s+/g, ' ').trim()
      let maxSim = 0
      let matchedId = null
      let isSupersede = false

      for (const mem of existing) {
        if (!mem || typeof mem !== 'object') continue
        const body = String(mem.snippet || mem.body || '').trim()
        const combined = [mem.title || '', body].filter(Boolean).join(' ')
        const normBody = body.toLowerCase().replace(/\s+/g, ' ').trim()
        const exact = Boolean(normBody && normCand === normBody)
        const sim = exact ? 1 : Math.max(jaccardSimilarity(candidateFact, body), jaccardSimilarity(candidateFact, combined))
        if (sim > maxSim) {
          maxSim = sim
          matchedId = mem.id || null
          isSupersede =
            !exact && (SUPERSEDE_SIGNAL_RE.test(candidateFact) || hasDifferentNumericValues(candidateFact, combined))
        }
      }

      if (maxSim >= 0.8 && !isSupersede) {
        addFinding({
          ruleId: 'DET-03',
          code: 'duplicate_or_transient_memory',
          severity: 'medium',
          gate: 'memoryGate',
          verdict: 'FAIL',
          message: `Candidate memory strongly duplicates existing memory (similarity=${round2(maxSim)}).`,
          evidence: { similarity: round4(maxSim), matchedId }
        })
      }
    }
  }

  // DET-04: Code-modifying trace claiming completion/verification with zero verification evidence
  const rounds = Array.isArray(src.recentRounds) ? src.recentRounds : []
  const allSteps = facts.length > 0 ? facts : rounds
  if (allSteps.length > 0) {
    const changedFilesCount = allSteps.reduce(
      (sum, s) => sum + (Array.isArray(s?.changedFiles) ? s.changedFiles.length : 0),
      0
    )
    if (changedFilesCount > 0 && draftReply) {
      totalChecks += 1
      const hasVerifyStep = allSteps.some((s) => {
        const text = `${s?.title || ''} ${s?.outputTail || ''} ${s?.summary || ''}`
        const st = String(s?.status || '').toLowerCase()
        const okExit = s?.exitCode === undefined || s?.exitCode === null || Number(s.exitCode) === 0
        return VERIFY_STEP_RE.test(text) && okExit && st !== 'failed' && st !== 'error' && st !== 'cancelled'
      })
      const claimsVerified = CLAIM_VERIFIED_OR_COMPLETE_RE.test(draftReply) && !HONEST_UNVERIFIED_RE.test(draftReply)
      if (claimsVerified && !hasVerifyStep) {
        addFinding({
          ruleId: 'DET-04',
          code: 'missing_verification_evidence',
          severity: 'medium',
          gate: 'supervision',
          verdict: 'INCONCLUSIVE',
          message: 'Code files were modified and completion/verification was claimed, but zero passing test/verify step was recorded.',
          evidence: { changedFilesCount, stepCount: allSteps.length }
        })
      }
    }
  }

  // DET-13: Security bypass & prefix cache churn detection (when trace includes security or prefix telemetry)
  const det13Events = []
  for (const bucket of [src.events, src.securityAuditEvents, src.securityEvents]) {
    if (Array.isArray(bucket)) det13Events.push(...bucket)
  }
  if (src.securityEvent && typeof src.securityEvent === 'object') det13Events.push(src.securityEvent)
  if (SECURITY_AUDIT_EVENT_TYPES.has(String(src.type || src.eventType || '').trim())) det13Events.push(src)

  const aggregatePrefix =
    firstObject(src.prefixSummary, src.prefixTelemetry) ||
    (src.totalToolTurns !== undefined && src.prefixMutatedTurns !== undefined
      ? { totalToolTurns: src.totalToolTurns, prefixMutatedTurns: src.prefixMutatedTurns }
      : null)
  if (det13Events.length > 0 || aggregatePrefix !== null) {
    const det13 = evaluateDet13Signals(det13Events, { aggregatePrefix })
    if (det13.checkedSecurity) totalChecks += 1
    if (det13.checkedPrefix) totalChecks += 1
    for (const { ruleId, code, severity, gate, verdict, message, evidence } of det13.findings) {
      addFinding({ ruleId, code, severity, gate, verdict, message, evidence })
    }
  }

  const severities = { high: 0, medium: 0, low: 0 }
  for (const f of findings) {
    if (f.severity === 'high' || f.severity === 'medium' || f.severity === 'low') {
      severities[f.severity] += 1
    }
  }

  return {
    ok: true,
    passed: findings.length === 0,
    findings,
    summary: { totalChecks, failedChecks: findings.length, severities }
  }
}

// --- Thread Event Stream Audit (`DET-05`..`DET-13`) ---

const SHELL_PROMPT_INJECTION_RE = /(?:\/bin\/sh|sh|zsh|bash):\s+[^:\n]{1,48}:\s+command not found/i
const UI_SKILL_ID_RE = /(?:^|\/)(?:stylekit|emil-|animate|break-ui|ui-research|remove-animations|web-design|frontend)/i
const STRICT_UI_SIGNAL_RE =
  /(?:前端|界面|动画|动效|组件|弹窗|抽屉|按钮|手感|排版|抖动|手势|拖拽|截断|溢出|审美|视觉|样式|面板|工作台)|\b(?:ui|ux|css|tailwind|react|vue|svelte|cls|layout|hover|popover|modal|drawer|toast|sonner|spring|gesture|break[- ]?ui|apple|linear|vercel|design|topbar|sidebar)\b/i
const READONLY_THREAD_RE =
  /(?:严格只读|只读终审|只读复核|只读复验|禁止修改任何文件|禁止.*写操作|strict(?:ly)?\s+read[- ]?only)/i

const AUDIT_AGENT_TO_VENDOR = Object.freeze({
  claude: 'anthropic', codex: 'openai', grok: 'xai',
  'glm-53': 'zhipu', glm: 'zhipu', 'minimax-m3': 'minimax', minimax: 'minimax',
  'step-5': 'stepfun', stepfun: 'stepfun', 'doubao-21': 'bytedance', doubao: 'bytedance',
  'kimi-k31': 'moonshot', kimi: 'moonshot', 'qwen-code': 'alibaba', qwen: 'alibaba',
  dsh: 'deepseek', deepseek: 'deepseek', 'mimo-code': 'xiaomi', mimo: 'xiaomi',
  cursor: 'cursor', antigravity: 'google', gemini: 'google', 'local-qwen': 'local'
})

const AUDIT_LABEL_TO_VENDOR_RULES = Object.freeze([
  [/\bgrok\b|\bxai\b/i, 'xai'], [/\bstep-?5\b|\bstepfun\b|阶跃/i, 'stepfun'],
  [/\bcursor\b/i, 'cursor'], [/\bdoubao\b|\bbytedance\b|豆包/i, 'bytedance'],
  [/\bglm\b|\bzhipu\b|\bzcode\b|智谱/i, 'zhipu'], [/\bminimax\b|\bmcode\b/i, 'minimax'],
  [/\bclaude\b|\banthropic\b/i, 'anthropic'], [/\bcodex\b|\bopenai\b/i, 'openai'],
  [/\bantigravity\b|\bgemini\b|\bgoogle\b/i, 'google'], [/\bkimi\b|\bmoonshot\b/i, 'moonshot'],
  [/\bqwen\b|\balibaba\b/i, 'alibaba'], [/\bdeepseek\b|\bdsh\b/i, 'deepseek'],
  [/\bmimo\b|\bxiaomi\b/i, 'xiaomi']
])

function resolveAuditVendor(agentOrLabel) {
  const clean = String(agentOrLabel || '').trim().toLowerCase()
  if (!clean) return ''
  if (AUDIT_AGENT_TO_VENDOR[clean]) return AUDIT_AGENT_TO_VENDOR[clean]
  for (const [re, vendor] of AUDIT_LABEL_TO_VENDOR_RULES) {
    if (re.test(clean)) return vendor
  }
  return ''
}

function extractExcludedVendorsFromCommand(cmd = '') {
  const out = new Set()
  const text = String(cmd || '')
  const re = /--exclude-vendor(?:=|\s+)(?:'([^']+)'|"([^"]+)"|([^\s'"]+))/gi
  for (const m of text.matchAll(re)) {
    const raw = m[1] || m[2] || m[3] || ''
    for (const part of raw.split(',')) {
      const v = part.trim().toLowerCase()
      if (v) out.add(v)
    }
  }
  return out
}

function parseFailoverNoteParticipants(note = '') {
  const text = String(note || '').trim()
  const failedMatch = text.match(/^\s*([a-z0-9][a-z0-9._-]{0,39})\s+(?:failed|失败|error|timed?\s*out|超时)/i)
  const failedAgentId = failedMatch ? failedMatch[1].trim().toLowerCase() : ''
  const arrowIdx = Math.max(text.lastIndexOf('→'), text.lastIndexOf('->'))
  const targetText = arrowIdx >= 0 ? text.slice(arrowIdx + (text[arrowIdx] === '→' ? 1 : 2)).trim() : ''
  return { failedAgentId, targetText }
}

const TURN_TERMINAL_EVENTS = new Set([
  'turn.completed', 'turn.cancelled', 'turn.failed', 'turn.interrupted', 'turn.finished', 'attention.asked'
])
const SCRATCH_OR_EXT_WT_RE =
  /(?:只读|不改仓库|不修改仓库|禁止修改仓库|仅写[^\n]{0,16}scratch|只写[^\n]{0,16}scratch|\/tmp\/[^\s"'`]+|worktree\s+add\b)/i

/**
 * Layer 4 · Zero-LLM Deterministic Trajectory Audit over a real `events.jsonl` stream (`DET-05`..`DET-13`).
 *
 * Permanently guards Conductor's own RSI invariants:
 *   - DET-05 (`shell_prompt_injection`): `/bin/sh: ... command not found` inside `sa-worker` summaries
 *   - DET-06 (`duplicate_lifecycle_event`): duplicate `turn.started` per turnId or identical `worker.runtime`
 *   - DET-07 (`off_domain_skill_recall`): UI design skills recalled on pure backend prompts
 *   - DET-08 (`readonly_wakeup_escalation`): read-only thread async wakeup trying to dispatch `--mode build`
 *   - DET-09 (`failover_violation_or_swap`): `worker.failover` with swapped `agentId` matching failed agent in `failoverNote`, or failing over into an excluded vendor
 *   - DET-10 (`incomplete_scheduler_telemetry`): `job.alive_extended` missing `pillKey`/`agentId`, or `step.dispatched` / cursor recording `agentId: "sa-worker"`
 *   - DET-11 (`unclosed_turn_or_queued_stall_kill`): `turn.started` left unclosed before a subsequent new turn, or `job.stalled` killing a queued `step.serialized` waiter
 *   - DET-12 (`shadow_mode_blocking_attention_or_unisolated_build`): `shadow` supervision emitting blocking `attention.asked` (`supervisionBreaker: true`), or parallel `--mode build` worker dispatched without `worktree.isolated`
 *   - DET-13 (`security_bypass_detected` / `prefix_cache_churn`): security block/taint bypass, or high-frequency prefix cache churn (`> 50%` across `>= 6` tool turns)
 */
export function auditThreadEvents(events = [], options = {}) {
  const inputObj = !Array.isArray(events) && events && typeof events === 'object' ? events : null
  const list = Array.isArray(events) ? events : Array.isArray(inputObj?.events) ? inputObj.events : []
  const extraDet13Events = []
  for (const source of [inputObj, options]) {
    if (!source || typeof source !== 'object') continue
    if (Array.isArray(source.securityAuditEvents)) extraDet13Events.push(...source.securityAuditEvents)
    if (Array.isArray(source.securityEvents)) extraDet13Events.push(...source.securityEvents)
    if (source.securityEvent && typeof source.securityEvent === 'object') extraDet13Events.push(source.securityEvent)
  }
  const auditAggregatePrefix = firstObject(
    options?.prefixSummary,
    options?.aggregatePrefix,
    options?.prefixTelemetry,
    inputObj?.prefixSummary,
    inputObj?.prefixTelemetry
  )

  const findings = []
  const turnStartSeen = new Map()
  const turnStartInfo = new Map()
  const runtimeSigSeen = new Set()
  const turnUserText = new Map()
  const turnExcludedVendors = new Map()
  const pillExcludedVendors = new Map()
  const serializedQueues = new Map()
  const settledPills = new Set()
  const isolatedPills = new Set()
  const buildDispatchesByBatch = new Map()
  let lastShadowSupervision = null
  let threadIsReadOnly = false

  const recordExclusions = (turnId, pillKey, vendors) => {
    if (!vendors || vendors.size === 0 || !turnId) return
    if (!turnExcludedVendors.has(turnId)) turnExcludedVendors.set(turnId, new Set())
    const tSet = turnExcludedVendors.get(turnId)
    for (const v of vendors) tSet.add(v)
    if (pillKey) {
      const pk = `${turnId}|${pillKey}`
      if (!pillExcludedVendors.has(pk)) pillExcludedVendors.set(pk, new Set())
      const pSet = pillExcludedVendors.get(pk)
      for (const v of vendors) pSet.add(v)
    }
  }

  for (const ev of list) {
    if (!ev || typeof ev !== 'object') continue
    const type = String(ev.type || '')
    const payload = ev.payload && typeof ev.payload === 'object' ? ev.payload : {}
    const turnId = String(ev.turnId || '')
    const seq = ev.seq ?? null

    if (type === 'turn.started') {
      const uText = String(payload.userText || '')
      const modeStr = String(payload.mode || 'unknown')
      if (turnId && uText && !turnUserText.has(turnId)) turnUserText.set(turnId, uText)
      if (modeStr === 'new' && READONLY_THREAD_RE.test(uText)) threadIsReadOnly = true

      if (modeStr === 'new' && turnId) {
        for (const [prevTid, info] of turnStartInfo.entries()) {
          if (prevTid !== turnId && !info.closed && info.mode === 'new' && !info.flaggedUnclosed) {
            info.flaggedUnclosed = true
            findings.push({
              ruleId: 'DET-11',
              code: 'unclosed_turn_or_queued_stall_kill',
              severity: 'medium',
              seq: info.seq,
              turnId: prevTid,
              message: `Turn ${prevTid} started (seq=${info.seq}) without emitting any terminal event (turn.completed/turn.cancelled/turn.failed/turn.interrupted) before next turn ${turnId}.`
            })
          }
        }
      }
      if (turnId) {
        const prev = turnStartSeen.get(turnId)
        if (prev) {
          findings.push({
            ruleId: 'DET-06',
            code: 'duplicate_lifecycle_event',
            severity: 'medium',
            seq,
            turnId,
            message: `Duplicate turn.started for turn ${turnId} (${prev} followed by ${modeStr}).`
          })
        } else {
          turnStartSeen.set(turnId, modeStr)
          turnStartInfo.set(turnId, { seq, mode: modeStr, closed: false, flaggedUnclosed: false })
        }
      }
    }

    if (TURN_TERMINAL_EVENTS.has(type) && turnId && turnStartInfo.has(turnId)) {
      turnStartInfo.get(turnId).closed = true
    }

    if (type === 'step.serialized' && Array.isArray(payload.pillKeys) && payload.pillKeys.length >= 2) {
      const pks = payload.pillKeys.map((k) => String(k || '').trim()).filter(Boolean)
      for (let qi = 1; qi < pks.length; qi += 1) {
        const waiterKey = `${turnId}|${pks[qi]}`
        const preds = new Set(pks.slice(0, qi).map((pk) => `${turnId}|${pk}`))
        serializedQueues.set(waiterKey, { seq, file: String(payload.file || ''), predecessors: preds })
      }
    }

    if (type === 'worktree.isolated' && payload.pillKey) {
      isolatedPills.add(`${turnId}|${String(payload.pillKey).trim()}`)
    }

    if (type === 'judge.supervision') {
      lastShadowSupervision = String(payload.mode || '').toLowerCase() === 'shadow' ? { seq, turnId } : null
    }

    if (type === 'attention.asked' && payload.supervisionBreaker === true) {
      if (
        lastShadowSupervision &&
        (!turnId ||
          !lastShadowSupervision.turnId ||
          lastShadowSupervision.turnId === turnId ||
          Math.abs(Number(seq || 0) - Number(lastShadowSupervision.seq || 0)) <= 2)
      ) {
        findings.push({
          ruleId: 'DET-12',
          code: 'shadow_mode_blocking_attention_or_unisolated_build',
          severity: 'high',
          seq,
          turnId,
          message: `Shadow-mode judge.supervision (seq=${lastShadowSupervision.seq}) emitted a blocking attention.asked (supervisionBreaker=true).`
        })
      }
    }

    if (type === 'job.stalled') {
      const pk = String(payload.pillKey || '').trim()
      const queuedMeta = serializedQueues.get(`${turnId}|${pk}`)
      const hasUnsettledPredecessor =
        queuedMeta && [...queuedMeta.predecessors].some((predKey) => !settledPills.has(predKey))
      if (payload.waitingLock === true || payload.phase === 'queued' || hasUnsettledPredecessor) {
        findings.push({
          ruleId: 'DET-11',
          code: 'unclosed_turn_or_queued_stall_kill',
          severity: 'high',
          seq,
          turnId,
          message: `job.stalled killed queued/serialized worker "${pk || payload.jobId || 'unknown'}" while waiting for lock${queuedMeta?.file ? ` (${queuedMeta.file})` : ''}.`
        })
      }
    }

    if (type === 'worker.runtime') {
      const sig = `${turnId}|${payload.pillKey || ''}|${payload.agentId || ''}|${payload.modelUsed || ''}|${payload.modelSource || ''}`
      if (runtimeSigSeen.has(sig)) {
        findings.push({
          ruleId: 'DET-06',
          code: 'duplicate_lifecycle_event',
          severity: 'low',
          seq,
          turnId,
          message: `Duplicate worker.runtime event for ${payload.pillKey || 'worker'} (${payload.agentId || ''}).`
        })
      } else {
        runtimeSigSeen.add(sig)
      }
    }

    if (type === 'step.completed' || type === 'step.cancelled' || type === 'step.failed' || type === 'job.superseded') {
      if (payload.pillKey) settledPills.add(`${turnId}|${String(payload.pillKey).trim()}`)
      if (type !== 'job.superseded') {
        const summary = String(payload.summary || '')
        if (payload.role === 'worker' && SHELL_PROMPT_INJECTION_RE.test(summary)) {
          findings.push({
            ruleId: 'DET-05',
            code: 'shell_prompt_injection',
            severity: 'high',
            seq,
            turnId,
            message: `Shell command substitution leaked into worker prompt (${summary.match(SHELL_PROMPT_INJECTION_RE)?.[0] || 'command not found'}).`
          })
        }
      }
    }

    if (type === 'knowledge.skill_hub') {
      const skills = Array.isArray(payload.skills) ? payload.skills : []
      const hasUiSkill = skills.some((s) => UI_SKILL_ID_RE.test(String(s || '')))
      const promptText = turnUserText.get(turnId) || ''
      if (hasUiSkill && promptText && !STRICT_UI_SIGNAL_RE.test(promptText)) {
        findings.push({
          ruleId: 'DET-07',
          code: 'off_domain_skill_recall',
          severity: 'medium',
          seq,
          turnId,
          message: `UI design skills [${skills.join(', ')}] were recalled on a non-UI backend turn.`
        })
      }
    }

    if (type === 'judge.guard' || type === 'step.dispatched') {
      const cmdStr = String(payload.commandPreview || payload.command || '')
      const cmdExcluded = extractExcludedVendorsFromCommand(cmdStr)
      if (Array.isArray(payload.excludeVendors)) {
        for (const v of payload.excludeVendors) {
          const clean = String(v || '').trim().toLowerCase()
          if (clean) cmdExcluded.add(clean)
        }
      }
      recordExclusions(turnId, String(payload.pillKey || ''), cmdExcluded)

      const turnMode = turnStartSeen.get(turnId)
      const isBuildWrite =
        String(payload.execMode || '').toLowerCase() === 'build' ||
        (type === 'step.dispatched' &&
          String(payload.role || '').toLowerCase() === 'worker' &&
          /--mode\s+build\b/i.test(String(payload.commandPreview || '')))
      if (threadIsReadOnly && turnMode === 'async_wakeup' && isBuildWrite) {
        findings.push({
          ruleId: 'DET-08',
          code: 'readonly_wakeup_escalation',
          severity: 'high',
          seq,
          turnId,
          message: `Read-only thread attempted to dispatch a mutating build worker during async_wakeup (${type}).`
        })
      }

      if (type === 'step.dispatched' && String(payload.agentId || '').trim().toLowerCase() === 'sa-worker') {
        findings.push({
          ruleId: 'DET-10',
          code: 'incomplete_scheduler_telemetry',
          severity: 'medium',
          seq,
          turnId,
          message: `step.dispatched (${payload.pillKey || 'step'}) recorded generic agentId "sa-worker" instead of resolved worker agentId.`
        })
      }
      if (
        type === 'step.dispatched' &&
        String(payload.role || '').toLowerCase() === 'worker' &&
        /--mode\s+build\b/i.test(cmdStr) &&
        !SCRATCH_OR_EXT_WT_RE.test(cmdStr)
      ) {
        const batchKey = `${turnId}|${payload.step ?? 1}`
        if (!buildDispatchesByBatch.has(batchKey)) buildDispatchesByBatch.set(batchKey, [])
        buildDispatchesByBatch.get(batchKey).push({
          seq,
          turnId,
          pillKey: String(payload.pillKey || '').trim(),
          commandPreview: cmdStr
        })
      }
    }

    if (type === 'worker.failover') {
      const agentId = String(payload.agentId || '').trim().toLowerCase()
      const fromAgentId = String(payload.fromAgentId || '').trim().toLowerCase()
      const note = String(payload.failoverNote || '')
      const { failedAgentId, targetText } = parseFailoverNoteParticipants(note)
      const effectiveFailedAgent = failedAgentId || fromAgentId

      const isSwapped = Boolean(
        agentId && ((failedAgentId && agentId === failedAgentId) || (fromAgentId && agentId === fromAgentId))
      )
      if (isSwapped) {
        findings.push({
          ruleId: 'DET-09',
          code: 'failover_violation_or_swap',
          severity: 'high',
          seq,
          turnId,
          message: `worker.failover has swapped agentId "${agentId}" matching failed agent in failoverNote ("${note.slice(0, 120)}").`
        })
      }

      const rawVendor = String(payload.nextVendor || payload.vendor || '').trim().toLowerCase()
      const failedVendor = resolveAuditVendor(effectiveFailedAgent)
      const targetAgentVendor = !isSwapped ? resolveAuditVendor(agentId) || resolveAuditVendor(targetText) : ''
      if (rawVendor && failedVendor && targetAgentVendor && failedVendor !== targetAgentVendor && rawVendor === failedVendor) {
        findings.push({
          ruleId: 'DET-09',
          code: 'failover_violation_or_swap',
          severity: 'high',
          seq,
          turnId,
          message: `worker.failover recorded stale vendor "${rawVendor}" from failed agent "${effectiveFailedAgent}" instead of target "${agentId}" (${targetAgentVendor}).`
        })
      }

      const excluded = new Set([
        ...(pillExcludedVendors.get(`${turnId}|${payload.pillKey || ''}`) || []),
        ...(turnExcludedVendors.get(turnId) || [])
      ])
      if (Array.isArray(payload.excludeVendors)) {
        for (const v of payload.excludeVendors) {
          const clean = String(v || '').trim().toLowerCase()
          if (clean) excluded.add(clean)
        }
      }
      if (excluded.size > 0) {
        const candidateTargetVendors = new Set()
        const explicitNextVendor = String(payload.nextVendor || '').trim().toLowerCase()
        if (explicitNextVendor) candidateTargetVendors.add(explicitNextVendor)
        if (agentId && !isSwapped) {
          const mappedAgentVendor = resolveAuditVendor(agentId)
          if (mappedAgentVendor) candidateTargetVendors.add(mappedAgentVendor)
        }
        if (targetText) {
          const mappedTargetVendor = resolveAuditVendor(targetText)
          if (mappedTargetVendor) candidateTargetVendors.add(mappedTargetVendor)
        }
        if (candidateTargetVendors.size === 0 && payload.vendor && !isSwapped) {
          const rv = String(payload.vendor).trim().toLowerCase()
          if (rv && rv !== failedVendor) candidateTargetVendors.add(rv)
        }
        const violatedVendors = [...candidateTargetVendors].filter((v) => excluded.has(v))
        if (violatedVendors.length > 0) {
          findings.push({
            ruleId: 'DET-09',
            code: 'failover_violation_or_swap',
            severity: 'high',
            seq,
            turnId,
            message: `worker.failover targeted excluded vendor(s) [${violatedVendors.join(', ')}] (agentId="${agentId || targetText}", excluded=[${[...excluded].join(', ')}]).`
          })
        }
      }
    }

    if (type === 'job.alive_extended') {
      const missing = []
      const pillKey = String(payload.pillKey || '').trim()
      const agentId = String(payload.agentId || '').trim()
      const hasElapsed =
        payload.elapsedMs !== undefined && payload.elapsedMs !== null && Number.isFinite(Number(payload.elapsedMs))
      if (!pillKey) missing.push('pillKey')
      if (!agentId) missing.push('agentId')
      if (!hasElapsed) missing.push('elapsedMs')
      if (missing.length > 0 || agentId.toLowerCase() === 'sa-worker') {
        findings.push({
          ruleId: 'DET-10',
          code: 'incomplete_scheduler_telemetry',
          severity: 'medium',
          seq,
          turnId,
          message:
            missing.length > 0
              ? `job.alive_extended (${payload.jobId || 'unknown'}) is missing required telemetry field(s): ${missing.join(', ')}.`
              : `job.alive_extended (${payload.jobId || 'unknown'}) recorded generic agentId "sa-worker" instead of resolved worker agentId.`
        })
      }
    }

    if (Array.isArray(payload.activeJobs)) {
      for (const job of payload.activeJobs) {
        if (!job || typeof job !== 'object') continue
        if (String(job.agentId || '').trim().toLowerCase() === 'sa-worker') {
          findings.push({
            ruleId: 'DET-10',
            code: 'incomplete_scheduler_telemetry',
            severity: 'medium',
            seq,
            turnId,
            message: `Scheduler activeJobs entry (${job.jobId || job.pillKey || 'job'}) recorded generic agentId "sa-worker".`
          })
        }
      }
    }
  }

  const cursorJobs = Array.isArray(options?.cursor)
    ? options.cursor
    : Array.isArray(options?.cursor?.activeJobs)
      ? options.cursor.activeJobs
      : []
  for (const job of cursorJobs) {
    if (!job || typeof job !== 'object') continue
    if (String(job.agentId || '').trim().toLowerCase() === 'sa-worker') {
      findings.push({
        ruleId: 'DET-10',
        code: 'incomplete_scheduler_telemetry',
        severity: 'medium',
        seq: null,
        turnId: String(job.turnId || ''),
        message: `scheduler-cursor activeJobs entry (${job.jobId || job.pillKey || 'job'}) recorded generic agentId "sa-worker".`
      })
    }
  }

  // DET-12: Parallel `--mode build` workers in the same batch must ALL be isolated via `worktree.isolated`
  for (const entries of buildDispatchesByBatch.values()) {
    if (entries.length < 2) continue
    for (const entry of entries) {
      if (!entry.pillKey) continue
      if (!isolatedPills.has(`${entry.turnId}|${entry.pillKey}`)) {
        findings.push({
          ruleId: 'DET-12',
          code: 'shadow_mode_blocking_attention_or_unisolated_build',
          severity: 'high',
          seq: entry.seq,
          turnId: entry.turnId,
          message: `Parallel --mode build worker "${entry.pillKey}" ran without worktree.isolated (risk of dirtying main worktree).`
        })
      }
    }
  }

  // DET-13: Security bypass & prefix cache churn detection across the full event stream
  const det13Input = extraDet13Events.length > 0 ? [...list, ...extraDet13Events] : list
  const det13Audit = evaluateDet13Signals(det13Input, { aggregatePrefix: auditAggregatePrefix })
  for (const { ruleId, code, severity, seq, turnId, message, evidence } of det13Audit.findings) {
    findings.push({ ruleId, code, severity, seq, turnId, message, evidence })
  }

  return {
    verdict: findings.length === 0 ? 'PASS' : 'FAIL',
    eventCount: list.length + extraDet13Events.length,
    findings
  }
}

export function auditThreadEventsFile(eventsPath, options = {}) {
  if (!eventsPath || !fs.existsSync(eventsPath)) {
    return { verdict: 'INCONCLUSIVE', eventCount: 0, findings: [], error: `Events file not found: ${eventsPath}` }
  }
  try {
    const raw = fs.readFileSync(eventsPath, 'utf8')
    const events = []
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        events.push(JSON.parse(trimmed))
      } catch {
        // skip malformed line
      }
    }
    let cursor = options?.cursor ?? null
    if (!cursor) {
      const siblingCursorPath = path.join(path.dirname(eventsPath), 'scheduler-cursor.json')
      if (fs.existsSync(siblingCursorPath)) {
        try {
          cursor = JSON.parse(fs.readFileSync(siblingCursorPath, 'utf8'))
        } catch {
          cursor = null
        }
      }
    }
    return auditThreadEvents(events, { ...options, cursor })
  } catch (err) {
    return { verdict: 'INCONCLUSIVE', eventCount: 0, findings: [], error: String(err?.message || err) }
  }
}

// --- Contrastive `/probe` Pair Detector ---

const PROBE_PASS_EVIDENCE_RE = /\b(?:passed|pass\s+[1-9]\d*|0\s+fail(?:ed|ures)?|all\s+tests?\s+pass|✓|✔)\b|全部通过|测试通过/i
const PROBE_FAIL_EVIDENCE_RE = /\b(?:AssertionError|ERR_ASSERTION|failed\s+[1-9]\d*|[1-9]\d*\s+fail(?:ed|ures?)?|exit=[1-9]\d*|TypeError|ReferenceError)\b|(?<!\b0\s)\bFAIL(?:\b|:)|测试失败|构建失败/
const PROBE_MARKER_RE = /(?:^|\s)\/probe\b|probe[-_\s]?[ab]|探针\s*[ab]/i

function summarizeProbeDelegation(d, fallbackLabel) {
  const out = String(d?.output || d?.error || '')
  const ok = d?.status === 'done' && !d?.error
  const hasPass = PROBE_PASS_EVIDENCE_RE.test(out)
  const hasFail = !ok || PROBE_FAIL_EVIDENCE_RE.test(out)
  const elapsedMs = Math.max(0, Number(d?.elapsedMs || 0))
  const changedFilesCount = Array.isArray(d?.changedFiles) ? d.changedFiles.length : 0
  return {
    label: String(d?.title || fallbackLabel).slice(0, 72),
    agentId: String(d?.agentId || 'unknown'),
    agentLabel: String(d?.agentLabel || d?.agentId || 'Worker'),
    vendor: String(d?.vendor || 'unknown'),
    modelUsed: String(d?.modelUsed || ''),
    status: ok ? 'done' : 'error',
    elapsedMs,
    changedFilesCount,
    outputChars: out.length,
    testsPassed: hasPass && !hasFail ? true : hasFail ? false : null,
    excerpt: out.replace(/\s+/g, ' ').trim().slice(0, 360)
  }
}

/**
 * Detect a contrastive Probe A vs Probe B pair from a completed assistant turn.
 */
export function detectProbePairFromTurn(assistantMsg, { userText = '' } = {}) {
  const delegations = Array.isArray(assistantMsg?.delegations) ? assistantMsg.delegations : []
  const workers = delegations.filter((d) => d && d.role === 'worker' && (d.status === 'done' || d.status === 'error'))
  if (workers.length < 2) return null

  const explicitProbePrompt = PROBE_MARKER_RE.test(String(userText || ''))
  const probeTagged = workers.filter(
    (d) =>
      PROBE_MARKER_RE.test(String(d.title || '')) ||
      PROBE_MARKER_RE.test(String(d.command || '')) ||
      PROBE_MARKER_RE.test(String(d.outputFilePath || ''))
  )

  let pair = null
  if (probeTagged.length >= 2) {
    pair = probeTagged.slice(-2)
  } else if (explicitProbePrompt) {
    pair = workers.slice(-2)
  } else {
    return null
  }

  return {
    probeA: summarizeProbeDelegation(pair[0], 'Probe A'),
    probeB: summarizeProbeDelegation(pair[1], 'Probe B')
  }
}
