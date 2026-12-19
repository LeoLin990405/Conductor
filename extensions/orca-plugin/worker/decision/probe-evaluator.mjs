/**
 * probe-evaluator.mjs — Runtime `/probe` Contrastive Scorer + Decision Model + Fugu Nano Feedback (v9.9).
 *
 * Bridges Harness² Propose–Probe–Compose directly into Conductor's Decision Model and Fugu Nano ledger:
 *   1. Detects Probe A vs Probe B delegations from a `/probe` turn (`detectProbePairFromTurn`).
 *   2. Scores Probe A vs Probe B objectively (exit status, test evidence, diff scope, latency),
 *      optionally querying the configured SystemOne / Decision Model endpoint for semantic ranking
 *      (strict fail-open to deterministic scoring when offline).
 *   3. Records winning strategy outcomes into Fugu Nano's `recordRoutingExperience` ledger so
 *      future dispatches automatically learn from `/probe` matchups.
 */

import { recordRoutingExperience } from './fugunano-learner.mjs'

const PASS_EVIDENCE_RE = /\b(?:passed|pass\s+[1-9]\d*|0\s+fail(?:ed|ures)?|all\s+tests?\s+pass|✓|✔)\b|全部通过|测试通过/i
const FAIL_EVIDENCE_RE = /\b(?:AssertionError|ERR_ASSERTION|failed\s+[1-9]\d*|[1-9]\d*\s+fail(?:ed|ures?)?|exit=[1-9]\d*|TypeError|ReferenceError)\b|(?<!\b0\s)\bFAIL(?:\b|:)|测试失败|构建失败/
const PROBE_MARKER_RE = /(?:^|\s)\/probe\b|probe[-_\s]?[ab]|探针\s*[ab]/i

function summarizeProbeDelegation(d, fallbackLabel) {
  const out = String(d?.output || d?.error || '')
  const ok = d?.status === 'done' && !d?.error
  const hasPass = PASS_EVIDENCE_RE.test(out)
  const hasFail = !ok || FAIL_EVIDENCE_RE.test(out)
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

function deterministicScoreProbe(p, peerElapsedMs) {
  let score = p.status === 'done' ? 0.52 : 0.08
  if (p.testsPassed === true) score += 0.28
  else if (p.testsPassed === false) score -= 0.22
  if (p.outputChars >= 120) score += 0.1
  else if (p.outputChars >= 30) score += 0.04
  if (p.elapsedMs > 0 && peerElapsedMs > 0) {
    const ratio = peerElapsedMs / (p.elapsedMs + peerElapsedMs)
    score += Math.min(0.1, Math.max(0, ratio * 0.12))
  }
  return Math.max(0, Math.min(1, Number(score.toFixed(3))))
}

async function tryDecisionModelProbeRank({ probeA, probeB, goal, policy, fetchImpl, timeoutMs = 4500 }) {
  const backend = String(policy?.decisionBackend || '').trim().toLowerCase()
  const endpoint = String(policy?.decisionEndpoint || '').trim()
  if (!endpoint || (backend !== 'local-http' && backend !== 'nemotron-api')) {
    return null
  }
  const url = /\/chat\/completions\/?$/i.test(endpoint)
    ? endpoint
    : `${endpoint.replace(/\/+$/, '')}/v1/chat/completions`

  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ac.signal,
      body: JSON.stringify({
        model: policy?.decisionModel || 'Qwen/Qwen3-4B',
        temperature: 0,
        max_tokens: 180,
        messages: [
          {
            role: 'system',
            content:
              'You are a strict SystemOne contrastive probe evaluator. Compare Probe A vs Probe B using real execution status, test evidence, and latency. Return ONLY JSON: {"winner":"A"|"B"|"tie","confidence":0.0-1.0,"reason":"<concise Chinese reason>"}'
          },
          {
            role: 'user',
            content: JSON.stringify({
              goal: String(goal || '').slice(0, 260),
              probeA: {
                label: probeA.label,
                agent: probeA.agentLabel,
                status: probeA.status,
                testsPassed: probeA.testsPassed,
                elapsedMs: probeA.elapsedMs,
                changedFiles: probeA.changedFilesCount,
                excerpt: probeA.excerpt
              },
              probeB: {
                label: probeB.label,
                agent: probeB.agentLabel,
                status: probeB.status,
                testsPassed: probeB.testsPassed,
                elapsedMs: probeB.elapsedMs,
                changedFiles: probeB.changedFilesCount,
                excerpt: probeB.excerpt
              }
            })
          }
        ]
      })
    })
    if (!res?.ok) return null
    const data = await res.json().catch(() => null)
    const content = String(data?.choices?.[0]?.message?.content || '').trim()
    const match = content.match(/\{[\s\S]*\}/)
    if (!match) return null
    const parsed = JSON.parse(match[0])
    const rawWinner = String(parsed?.winner || '').trim().toUpperCase()
    const winner = rawWinner === 'A' || rawWinner === 'B' ? rawWinner : rawWinner === 'TIE' ? 'tie' : null
    if (!winner) return null
    const confNum = Number(parsed?.confidence)
    const confidence = Number.isFinite(confNum) ? Math.max(0, Math.min(1, Number(confNum.toFixed(2)))) : 0.72
    const reason = String(parsed?.reason || '').trim().slice(0, 180)
    return { winner, confidence, reason }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Contrastively score Probe A vs Probe B, optionally query Decision Model,
 * and write winning strategy evidence back into Fugu Nano's routing experience ledger.
 */
export async function evaluateProbeContrast({
  probeA,
  probeB,
  goal = '',
  repo = '',
  policy = {},
  fetchImpl = globalThis.fetch,
  ledgerPath = null,
  recordLedger = true
} = {}) {
  if (!probeA || !probeB) return null

  const scoreA = deterministicScoreProbe(probeA, probeB.elapsedMs)
  const scoreB = deterministicScoreProbe(probeB, probeA.elapsedMs)
  const diff = Number((scoreA - scoreB).toFixed(3))

  let winner = Math.abs(diff) < 0.04 ? 'tie' : diff > 0 ? 'A' : 'B'
  let confidence = Number(Math.min(0.96, Math.max(0.5, 0.55 + Math.abs(diff) * 0.9)).toFixed(2))
  let scorer = 'deterministic'
  let reason =
    winner === 'tie'
      ? `两路探针得分接近（A=${scoreA} vs B=${scoreB}），建议融合二者优势。`
      : winner === 'A'
        ? `Probe A（${probeA.agentLabel}）在执行状态/验证证据上领先（${scoreA} vs ${scoreB}）。`
        : `Probe B（${probeB.agentLabel}）在执行状态/验证证据上领先（${scoreB} vs ${scoreA}）。`

  const dmRank = await tryDecisionModelProbeRank({ probeA, probeB, goal, policy, fetchImpl })
  if (dmRank) {
    winner = dmRank.winner
    confidence = dmRank.confidence
    scorer = 'decision-model'
    if (dmRank.reason) reason = dmRank.reason
  }

  let ledgerRecorded = false
  if (recordLedger && ledgerPath && winner !== 'tie') {
    const winProbe = winner === 'A' ? probeA : probeB
    const loseProbe = winner === 'A' ? probeB : probeA
    try {
      if (winProbe.agentId && winProbe.agentId !== 'unknown') {
        const rec = recordRoutingExperience(
          {
            role: 'implement',
            repo: String(repo || ''),
            agentId: winProbe.agentId,
            vendor: winProbe.vendor,
            ok: winProbe.status === 'done',
            durationMs: winProbe.elapsedMs,
            costTier: 'standard',
            note: `probe_contrast_winner (${scorer}, conf=${confidence})`
          },
          { ledgerPath }
        )
        ledgerRecorded = Boolean(rec?.ok)
      }
      if (loseProbe.agentId && loseProbe.agentId !== 'unknown' && loseProbe.status !== 'done') {
        recordRoutingExperience(
          {
            role: 'implement',
            repo: String(repo || ''),
            agentId: loseProbe.agentId,
            vendor: loseProbe.vendor,
            ok: false,
            durationMs: loseProbe.elapsedMs,
            costTier: 'standard',
            note: `probe_contrast_failed (${scorer})`
          },
          { ledgerPath }
        )
      }
    } catch {
      // strict fail-open on ledger write
    }
  }

  return {
    winner,
    confidence,
    scorer,
    reason,
    ledgerRecorded,
    probeA: { ...probeA, score: scoreA },
    probeB: { ...probeB, score: scoreB },
    evaluatedAt: Date.now()
  }
}
